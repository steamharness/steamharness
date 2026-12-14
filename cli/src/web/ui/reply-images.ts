import { isInlineConversationImage } from '../conversation-paths';

export type LoadReplyImage = (sessionId: string, messageId: string, path: string, signal: AbortSignal) => Promise<Blob>;
interface ImageRequest { controller: AbortController; url?: string; pending: Promise<string | undefined> }

/** One reply may rebuild its Markdown on each text delta. Share in-flight reads and revoke discarded URLs. */
export class ReplyImages {
  private readonly requests = new Map<string, ImageRequest>();
  private readonly bound = new WeakMap<HTMLImageElement, string>();
  private readonly waiting = new Map<HTMLImageElement, () => void>();
  private observer?: IntersectionObserver;

  constructor(private readonly load: LoadReplyImage | undefined, private readonly fallback: (image: HTMLImageElement) => void) {}

  update(root: HTMLElement, sessionId: string, messageId: string | undefined, viewed: ReadonlyMap<string, string>): void {
    const active = new Set<string>();
    for (const image of this.waiting.keys()) if (!root.contains(image)) this.unwatch(image);
    for (const image of root.querySelectorAll<HTMLImageElement>('img[data-workflow-image]')) {
      const path = image.dataset.workflowImage!;
      const source = viewed.get(imageKey(path));
      if (source) {
        this.unwatch(image); this.bound.delete(image);
        if (image.getAttribute('src') !== source) image.src = source;
        continue;
      }
      if (!this.load || !messageId) { this.fallback(image); continue; }
      const key = JSON.stringify([sessionId, messageId, path]);
      active.add(key);
      if (this.bound.get(image) === key) continue;
      this.bound.set(image, key);
      const start = () => {
        const request = this.request(key, sessionId, messageId, path);
        void request.pending.then(url => {
          if (request.controller.signal.aborted || !root.contains(image) || this.bound.get(image) !== key) return;
          if (url) image.src = url; else this.fallback(image);
        });
      };
      if (typeof IntersectionObserver === 'undefined' || this.requests.has(key)) start();
      else {
        this.observer ??= new IntersectionObserver(entries => {
          for (const entry of entries) if (entry.isIntersecting) {
            const image = entry.target as HTMLImageElement;
            this.waiting.get(image)?.(); this.unwatch(image);
          }
        }, { rootMargin: '320px' });
        this.waiting.set(image, start); this.observer.observe(image);
      }
    }
    this.releaseExcept(active);
  }

  private unwatch(image: HTMLImageElement): void {
    if (this.waiting.delete(image)) this.observer?.unobserve(image);
  }

  private request(key: string, sessionId: string, messageId: string, path: string): ImageRequest {
    const cached = this.requests.get(key);
    if (cached) return cached;
    const controller = new AbortController();
    const request: ImageRequest = { controller, pending: this.load!(sessionId, messageId, path, controller.signal).then(blob => {
      if (controller.signal.aborted || !isInlineConversationImage(blob.type, blob.size)) return;
      request.url = URL.createObjectURL(blob); return request.url;
    }).catch(() => undefined) };
    this.requests.set(key, request); return request;
  }

  dispose(): void {
    this.observer?.disconnect(); this.waiting.clear(); this.releaseExcept(new Set());
  }

  private releaseExcept(active: ReadonlySet<string>): void {
    for (const [key, request] of this.requests) {
      if (active.has(key)) continue;
      request.controller.abort();
      if (request.url) URL.revokeObjectURL(request.url);
      this.requests.delete(key);
    }
  }
}

export function imageKey(path: string): string {
  return /^[a-z]:[\\/]/i.test(path) ? path.replaceAll('\\', '/').replace(/^./, drive => drive.toUpperCase()) : path;
}
