// HTTP initialization and navigation can run before EventSource connects.
const HANDSHAKE_MS = 15_000;
const HEARTBEAT_TIMEOUT_MS = 65_000;
// Keep page-owned requests alive through several of the client's reconnect attempts.
const RECONNECT_GRACE_MS = 15_000;
const CLOSED_PAGE_MS = 2 * HEARTBEAT_TIMEOUT_MS;

type Stream = 'socket' | 'heartbeat';
interface Page { lifetime: AbortController; stream?: Stream; hostDetached?: boolean; timer?: ReturnType<typeof setTimeout> }

/** Page presence is separate from the lease that protects an executing Bot. */
export class ConversationPages {
  private readonly pages = new Map<string, Page>();
  private readonly closed = new Map<string, number>();
  constructor(private readonly detach: (id: string) => void) {}

  touch(id: string, stream?: Stream): AbortSignal | undefined {
    const closedAt = this.closed.get(id);
    if (closedAt !== undefined) {
      if (Date.now() - closedAt < CLOSED_PAGE_MS) return;
      this.closed.delete(id);
    }
    const page: Page = this.pages.get(id) ?? { lifetime: new AbortController() };
    this.pages.set(id, page);
    page.stream = stream ?? page.stream;
    if (stream) page.hostDetached = false;
    this.arm(id, page);
    return page.lifetime.signal;
  }

  heartbeat(id: string): void {
    const page = this.pages.get(id);
    if (page?.stream === 'heartbeat') { page.hostDetached = false; this.arm(id, page); }
  }

  /** Studio and its renderer can disconnect in either order. A live stream still counts. */
  hostDetached(): void {
    for (const [id, page] of this.pages) {
      if (page.stream) page.hostDetached = true;
      else this.remove(id);
    }
  }

  disconnect(id: string, signal: AbortSignal): void {
    const page = this.pages.get(id);
    if (page?.lifetime.signal !== signal) return;
    if (page.hostDetached) { this.remove(id); return; }
    page.stream = undefined;
    this.arm(id, page, RECONNECT_GRACE_MS);
  }

  leave(id: string): void {
    // A close can overtake an already queued ready, navigation or EventSource request.
    this.closed.delete(id);
    this.closed.set(id, Date.now());
    if (this.closed.size > 1024) this.closed.delete(this.closed.keys().next().value!);
    this.remove(id);
  }

  close(): void {
    for (const page of this.pages.values()) { clearTimeout(page.timer); page.lifetime.abort(); }
    this.pages.clear(); this.closed.clear();
  }

  private arm(id: string, page: Page, timeout = page.stream === 'heartbeat' ? HEARTBEAT_TIMEOUT_MS : page.stream === 'socket' ? 0 : HANDSHAKE_MS): void {
    clearTimeout(page.timer);
    page.timer = timeout ? setTimeout(() => this.remove(id), timeout) : undefined;
    page.timer?.unref();
  }

  private remove(id: string): void {
    const page = this.pages.get(id);
    if (!page) return;
    this.pages.delete(id); clearTimeout(page.timer); page.lifetime.abort();
    this.detach(id);
  }
}
