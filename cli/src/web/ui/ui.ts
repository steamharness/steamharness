import { marked } from 'marked';
import { decodeHTMLStrict as markdownValue } from 'entities';
import DOMPurify from 'dompurify';
import { projectBotGlyphSvg } from '@steamharness/project-card-metadata/avatar';
import type { Attachment } from '../workflow-types';
import { fileLinkTarget } from './output-file-links';
import { markdownMath } from './markdown-math';
import { markdownSources } from './markdown-context-menu';
import { localImagePath } from '../conversation-paths';
import { t } from '../localization';

const botGlyph = projectBotGlyphSvg();
const iconContent = (name: string) => name === 'steamharness-bot' ? botGlyph : '';
export const iconHtml = (name: string): string => `<span class="codicon codicon-${name}" aria-hidden="true">${iconContent(name)}</span>`;
export function updateIcon(root: HTMLElement, name?: string): void {
  if (name === undefined) { if (root.childNodes.length) { root.replaceChildren(); } return; }
  const className = `codicon codicon-${name}`;
  const current = root.firstElementChild;
  // Keep the glyph node so streamed updates do not restart its animation.
  if (current?.classList.contains('codicon') && root.childNodes.length === 1) {
    if (current.className !== className) {
      const updateContents = name === 'steamharness-bot' || current.classList.contains('codicon-steamharness-bot');
      current.className = className;
      if (updateContents) { current.innerHTML = iconContent(name); }
    }
  } else { root.innerHTML = iconHtml(name); }
}

/** Snapshot boundaries before DOM moves; live Range objects change when insertBefore detaches their nodes. */
export function captureSelection(root: Node): (() => void) | undefined {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return;
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  if (!anchorNode || !focusNode || !root.contains(anchorNode) && !root.contains(focusNode)) return;
  const anchorText = anchorNode.textContent, focusText = focusNode.textContent;
  const scrollers = new Map<Element, { top: number; left: number }>();
  for (const boundary of [anchorNode, focusNode]) {
    for (let element = boundary instanceof Element ? boundary : boundary.parentElement; element && root.contains(element); element = element.parentElement) {
      if (!scrollers.has(element)) scrollers.set(element, { top: element.scrollTop, left: element.scrollLeft });
    }
  }
  const valid = (node: Node, offset: number, text: string | null): boolean => node.isConnected && node.textContent === text
    && offset <= (node.nodeType === Node.TEXT_NODE ? node.textContent!.length : node.childNodes.length);
  return () => {
    if (!valid(anchorNode, anchorOffset, anchorText) || !valid(focusNode, focusOffset, focusText)) return;
    if (selection.anchorNode !== anchorNode || selection.anchorOffset !== anchorOffset
      || selection.focusNode !== focusNode || selection.focusOffset !== focusOffset) {
      selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
    }
    for (const [element, { top, left }] of scrollers) {
      if (element.isConnected) { element.scrollTop = top; element.scrollLeft = left; }
    }
  };
}
export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
export function managedFileForUrl(url: string, files: Attachment[]): Attachment | undefined {
  let value = url;
  try { value = decodeURIComponent(url); } catch { /* Invalid escaping is left to the Markdown sanitizer. */ }
  const id = value.match(/(?:^|[/?#])(wf_[a-f0-9]{32})(?:$|[/?#])/i)?.[1];
  return files.find((file) => file.id === id || value === file.path || value === file.url || value === `file://${file.path}`);
}

export function mediaUrl(source: string, kind: 'audio' | 'video', files: Attachment[], baseUrl: string): string | undefined {
  const file = managedFileForUrl(source, files);
  const preview = file?.previewUrl ?? source;
  if (new RegExp(`^data:${kind}/[a-z0-9.+-]+;base64,`, 'i').test(preview)) { return preview; }
  try {
    const url = file?.previewUrl ? new URL(preview, baseUrl) : new URL(preview);
    if (url.protocol === 'http:' || url.protocol === 'https:') { return url.href; }
  } catch { /* Unresolved local paths are shown as output details. */ }
  return undefined;
}

const alerts = {
  NOTE: { label: () => t('Note'), icon: 'info' },
  TIP: { label: () => t('Tip'), icon: 'lightbulb' },
  IMPORTANT: { label: () => t('Important'), icon: 'report' },
  WARNING: { label: () => t('Warning'), icon: 'warning' },
  CAUTION: { label: () => t('Caution'), icon: 'error' },
};

function formatAlerts(fragment: DocumentFragment): void {
  for (const quote of fragment.querySelectorAll('blockquote')) {
    const first = quote.firstElementChild;
    const line = first?.firstChild;
    if (!first || first.localName !== 'p' || line?.nodeType !== Node.TEXT_NODE || (line.nextSibling && line.nextSibling.nodeName !== 'BR')) continue;
    const key = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i.exec(line.textContent ?? '')?.[1].toUpperCase() as keyof typeof alerts | undefined;
    if (!key) continue;
    const title = document.createElement('strong');
    title.className = 'markdown-alert-title';
    title.innerHTML = iconHtml(alerts[key].icon);
    title.append(alerts[key].label());
    quote.dataset.alert = key;
    line.nextSibling?.remove();
    line.remove();
    if (!first.hasChildNodes()) first.remove();
    quote.prepend(title);
  }
}

export function markdownFor(root: HTMLElement, text: string, files?: Attachment[], conversationImages?: boolean): string {
  markdownSources.set(root, text);
  return markdownHtml(text, files, conversationImages);
}

export function markdownHtml(text: string, files: Attachment[] = [], conversationImages = false): string {
  // Marked's block regexes can overflow on multi-megabyte base64 lines.
  // Restore URLs before sanitizing so inline HTML and unsafe links keep the same checks.
  const dataUrls = new Map<string, string>();
  const prefix = `STEAMHARNESSMEDIA${crypto.randomUUID().replaceAll('-', '')}X`;
  const source = text.replace(/data:[a-z0-9.+/-]+(?:;[a-z0-9._+-]+=[a-z0-9._+-]+)*;base64,[a-z0-9+/=]+/gi, url => {
    const key = `${prefix}${dataUrls.size}END`;
    dataUrls.set(key, url); return key;
  });
  const marker = new RegExp(`${prefix}\\d+END`, 'g');
  const restore = (value: string): string => dataUrls.size ? value.replace(marker, key => dataUrls.get(key) ?? key) : value;
  const renderer = new marked.Renderer();
  renderer.image = (token) => {
    const href = restore(markdownValue(token.href)), file = managedFileForUrl(href, files);
    const alt = markdownValue(token.tokens ? renderer.parser.parseInline(token.tokens, renderer.parser.textRenderer) : token.text);
    const title = markdownValue(token.title ?? '');
    if (conversationImages && !file && /^(?:\/(?!\/)|[a-z]:[\\/]|file:)/i.test(href)) {
      const path = localImagePath(href);
      if (!path) return escapeHtml(alt || href);
      return `<img loading="lazy" data-workflow-image="${escapeHtml(path)}" alt="${escapeHtml(alt || path.split(/[\\/]/).at(-1)!)}" title="${escapeHtml(title || path)}">`;
    }
    return `<img loading="lazy" src="${escapeHtml(file?.previewUrl ?? href)}" alt="${escapeHtml(alt)}"${title ? ` title="${escapeHtml(title)}"` : ''}${file ? ` data-workflow-file="${escapeHtml(file.id)}"` : ''}>`;
  };
  renderer.link = (token) => {
    const href = restore(markdownValue(token.href)), file = managedFileForUrl(href, files);
    return `<a href="${escapeHtml(file?.previewUrl ?? href)}"${token.title ? ` title="${escapeHtml(markdownValue(token.title))}"` : ''}${file ? ` data-workflow-file="${escapeHtml(file.id)}"` : fileLinkTarget(href) ? ` data-workflow-path="${escapeHtml(href)}"` : ''}>${renderer.parser.parseInline(token.tokens)}</a>`;
  };
  const math = /\\[([]|\$|(?:```|~~~)[ \t]*math/.test(source) ? markdownMath(renderer, prefix, restore) : undefined;
  const fragment = DOMPurify.sanitize(restore((math?.parser ?? marked).parse(source, { async: false, breaks: true, renderer })), {
    ALLOWED_TAGS: ['p', 'br', 'wbr', 'strong', 'em', 'del', 'b', 'i', 's', 'u', 'ins', 'mark', 'kbd', 'sub', 'sup', 'code', 'pre',
      'ul', 'ol', 'li', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
      'hr', 'a', 'img', 'details', 'summary', 'input'],
    ALLOWED_ATTR: ['href', 'title', 'src', 'alt', 'loading', 'class', 'open', 'start', 'align', 'data-workflow-file', 'data-workflow-path', 'data-workflow-image', 'type', 'checked', 'disabled'],
    RETURN_DOM_FRAGMENT: true,
  });
  for (const input of Array.from(fragment.querySelectorAll('input'))) { input.type = 'checkbox'; input.disabled = true; }
  for (const element of fragment.querySelectorAll('[align]')) {
    if (!element.matches('th, td') || !/^(left|center|right)$/i.test(element.getAttribute('align')!)) element.removeAttribute('align');
  }
  if (text.includes('[!')) formatAlerts(fragment);
  math?.render(fragment);
  const container = document.createElement('div'); container.append(fragment); return container.innerHTML;
}

export function iconButton(name: string, label: string, action: () => void): HTMLButtonElement {
  const button = document.createElement('button'); button.type = 'button'; button.className = 'icon-button';
  button.title = button.ariaLabel = label; button.innerHTML = iconHtml(name); button.addEventListener('click', action); return button;
}
