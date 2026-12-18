import type { PathReference } from '../conversation-paths';
import type { Attachment } from '../workflow-types';
import { t } from '../localization';
import { attachmentImageUrl, photoName } from './attachment-state';
import { documentCover, draftDocument } from './draft-document';
import { iconButton, iconHtml } from './ui';

type FileItem = Attachment | PathReference;
interface Tile { item: HTMLElement; signature: string; source?: Blob; cancel: AbortController; url?: string }
const keyOf = (file: FileItem) => 'id' in file ? `file:${file.id}` : `path:${file.path}`;
const maxBytes = 10 * 1024 * 1024;

/** Preview bytes belong to the picker, never to the persisted draft or the Bot input. */
export class DraftAttachments {
  private readonly tiles = new Map<string, Tile>();
  private readonly sources = new Map<string, Blob>();
  private scope = '';

  constructor(private readonly root: HTMLElement, private readonly actions: {
    card(file: FileItem): HTMLButtonElement;
    remove(file: FileItem): void;
    image(url: string, title: string): void;
  }) {
    root.setAttribute('role', 'group'); root.ariaLabel = t('Attachments');
    root.addEventListener('wheel', event => {
      if (event.ctrlKey || event.metaKey || event.deltaX || !event.deltaY || root.scrollWidth <= root.clientWidth) return;
      const previous = root.scrollLeft; root.scrollLeft += event.deltaY;
      if (root.scrollLeft !== previous) event.preventDefault();
    }, { passive: false });
  }

  remember(session: string, path: string, file: Blob): void {
    if (!file.size || file.size > maxBytes || !photoName.test(path) && !draftDocument.test(path)) return;
    const key = JSON.stringify([session, path]);
    this.sources.delete(key); this.sources.set(key, file);
    let bytes = 0, count = 0;
    for (const [id, blob] of [...this.sources].reverse()) {
      bytes += blob.size;
      if (bytes > 50 * 1024 * 1024 || ++count > 64) this.sources.delete(id);
    }
  }

  /** Transfer ownership of picker URLs before clearing the submitted draft. */
  takeImages(references: PathReference[]): Map<string, string> {
    const images = new Map<string, string>();
    for (const reference of references) {
      const tile = this.tiles.get(keyOf(reference));
      if (!tile?.url) continue;
      images.set(reference.path, tile.url);
      delete tile.url;
    }
    return images;
  }

  update(scope: string, session: string, files: Attachment[], references: PathReference[]): void {
    const switching = this.scope !== scope;
    if (switching) { this.clear(); this.scope = scope; }
    const current = new Map([...files, ...references].map(file => [keyOf(file), file]));
    for (const [key, tile] of this.tiles) {
      if (current.has(key)) continue;
      if (tile.item.dataset.path) this.sources.delete(JSON.stringify([session, tile.item.dataset.path]));
      this.release(tile); this.tiles.delete(key);
    }
    this.root.hidden = !current.size;
    let added = false;
    for (const [key, file] of current) {
      const previous = this.tiles.get(key), signature = JSON.stringify(file);
      const source = 'id' in file ? undefined : this.sources.get(JSON.stringify([session, file.path]));
      if (previous && previous.signature === signature && (!source || previous.source === source)) continue;
      const item = document.createElement('div'); item.className = 'attachment';
      const tile: Tile = { item, signature, source, cancel: new AbortController() };
      if (!('id' in file)) { item.classList.add('path-reference'); item.dataset.path = file.path; }
      const imageUrl = 'id' in file ? attachmentImageUrl(file) : undefined;
      if (imageUrl) this.picture(tile, file, imageUrl, t('Image'));
      else if (source && photoName.test(file.name) && typeof URL.createObjectURL === 'function') {
        const ext = file.name.split('.').at(-1)!.toLowerCase().replace('jpg', 'jpeg');
        tile.url = URL.createObjectURL(source.slice(0, source.size, `image/${ext}`));
        this.picture(tile, file, tile.url, file.name);
      } else this.file(tile, file, 'id' in file ? file.previewUrl : undefined);
      const remove = iconButton('close', 'id' in file ? t('Remove attachment') : t('Remove path reference'), () => this.actions.remove(file));
      remove.ariaLabel = `${remove.title}: ${file.name}`; item.append(remove);
      if (previous) {
        const focus = previous.item.contains(document.activeElement);
        const removing = previous.item.lastElementChild === document.activeElement;
        previous.item.replaceWith(item); this.release(previous);
        if (focus) (removing ? remove : item.querySelector('button'))?.focus({ preventScroll: true });
      } else { this.root.append(item); added = true; }
      this.tiles.set(key, tile);
    }
    if (switching) this.root.scrollLeft = 0;
    else if (added) this.root.scrollLeft = this.root.scrollWidth;
  }

  private picture(tile: Tile, file: FileItem, url: string, title: string): void {
    tile.item.classList.add('attachment-image');
    const button = document.createElement('button'); button.type = 'button'; button.className = 'attachment-preview';
    button.title = title; button.ariaLabel = `${t('Image')}: ${file.name}`;
    const img = document.createElement('img'); img.alt = title; img.decoding = 'async';
    img.addEventListener('error', () => {
      tile.item.classList.remove('attachment-image'); button.remove(); this.file(tile, file);
    }, { once: true, signal: tile.cancel.signal });
    img.src = url; button.append(img); button.addEventListener('click', () => this.actions.image(url, title)); tile.item.append(button);
  }

  private file(tile: Tile, file: FileItem, url?: string): void {
    tile.item.classList.add('attachment-file');
    const button = this.actions.card(file), cover = document.createElement('span');
    cover.className = 'draft-cover'; cover.dataset.kind = 'file'; cover.setAttribute('aria-hidden', 'true');
    const ext = file.name.split('.').at(-1)?.toLowerCase() ?? '';
    tile.item.dataset.format = ext; cover.innerHTML = iconHtml(file.kind === 'directory' ? 'folder' : 'file');
    cover.dataset.caption = file.kind === 'directory' ? t('Folder') : button.querySelector('.attachment-file-metadata')?.textContent ?? '';
    button.prepend(cover); tile.item.prepend(button);
    if (file.kind === 'directory' || !draftDocument.test(file.name) || (file.size ?? 0) > maxBytes) return;
    const { signal } = tile.cancel;
    void (async () => {
      let blob = tile.source;
      if (!blob && url && 'id' in file) {
        const address = new URL(url, location.href);
        if (address.origin !== location.origin || !address.pathname.endsWith(`/api/file/${encodeURIComponent(file.id)}`)) return;
        const response = await fetch(address, { signal, redirect: 'error', cache: 'no-store' });
        if (!response.ok) return;
        blob = await response.blob();
      }
      if (!blob || blob.size > maxBytes || signal.aborted) return;
      const bytes = await blob.arrayBuffer();
      if (signal.aborted) return;
      const page = documentCover(file.name, new Uint8Array(bytes));
      if (page) { cover.dataset.kind = 'document'; cover.replaceChildren(page); }
    })().catch(() => { /* A corrupt or unsupported document keeps the file card. */ });
  }

  private release(tile: Tile): void {
    tile.cancel.abort(); if (tile.url) URL.revokeObjectURL(tile.url); tile.item.remove();
  }
  private clear(): void { for (const tile of this.tiles.values()) this.release(tile); this.tiles.clear(); }
  dispose(): void { this.clear(); this.sources.clear(); }
}
