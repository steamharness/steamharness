import { createHash } from 'node:crypto';
import {
  compareNotices,
  matchesNotice,
  summarize,
  type Notice,
  type Summary,
  type Page,
  type NotificationQuery,
} from '../../../../shared/notifications/index';
export type Source = Notice['origin'];
export type Heads = Record<Source, number>;
export type Snapshot = Summary & {
  chatUnread: number;
  byOrigin: Record<'online' | 'local', Summary['counts']>;
  heads: Heads;
  previews: Notice[];
  offline: boolean;
};
export interface ChatCount {
  id: string;
  title: string;
  detail: string;
  time: number;
  count: number;
  avatarUrl?: string;
}
export function conversations(chats: ChatCount[]): Notice[] {
  return chats
    .map(
      (row) =>
        ({
          id: 'chat-' + row.id,
          title: row.title,
          detail: row.detail,
          time: row.time,
          version: row.time,
          category: 'collaboration',
          origin: 'chat',
          kind: 'chat',
          read: row.count === 0,
          archived: false,
          ...(row.count > 0 ? { count: row.count } : {}),
          ...(row.avatarUrl && row.avatarUrl.length <= 512 * 1024 ? { avatarUrl: row.avatarUrl } : {}),
          level: 'info',
          target: { type: 'chat', id: row.id },
        }) as Notice,
    )
    .sort(compareNotices);
}
function chatVersion(chats: Notice[]) {
  // Read summaries can change below the tray's twelve newest rows without changing any badge.
  return chats.length ? Number.parseInt(createHash('sha256')
    .update(JSON.stringify(chats.map(n => [n.id, n.time, n.count, n.title, n.detail])))
    .digest('hex').slice(0, 12), 16) : 0;
}

export function snapshot(
  online: Summary,
  local: Summary,
  chats: Notice[],
  previews: Notice[],
  offline: boolean,
): Snapshot {
  const chat = summarize(chats);
  const result: Snapshot = {
    unread: 0,
    chatUnread: chat.unread,
    byOrigin: { online: online.counts, local: local.counts },
    counts: {},
    version: online.version,
    heads: { online: online.version, local: local.version, chat: chatVersion(chats) },
    previews: [...previews, ...chats.filter(item => !item.read)].sort(compareNotices).slice(0, 12),
    offline,
  };
  for (const group of [online, local, chat]) {
    for (const [key, count] of Object.entries(group.counts)) {
      const category = key as Notice['category'];
      result.counts[category] = (result.counts[category] ?? 0) + count;
    }
    result.unread += group.unread;
    if (group.latest && (!result.latest || compareNotices(group.latest, result.latest) < 0))
      result.latest = group.latest;
  }
  return result;
}
export type SourcePages = Partial<Record<Source, Page>>;
type Positions = Partial<Record<Source, string>>;
/** Keep a cursor for each contributing source. Do not advance over fetched rows that didn't fit. */
export function combine(pages: SourcePages, query: NotificationQuery, positions: Positions = {}) {
  const items = Object.values(pages)
    .flatMap((page) => page.items)
    .sort(compareNotices)
    .slice(0, query.limit ?? 40);
  const next = { ...positions };
  let more = false;
  for (const [name, page] of Object.entries(pages)) {
    const source = name as Source;
    const consumed = items.filter((item) => item.origin === source);
    const last = consumed.at(-1);
    if (last) next[source] = new Date(last.time).toISOString() + '_' + last.id;
    if (page.next || consumed.length < page.items.length) more = true;
  }
  return {
    items,
    next: more ? JSON.stringify(next) : undefined,
    heads: { local: pages.local?.version ?? 0, online: pages.online?.version ?? 0, chat: pages.chat?.version ?? 0 },
  };
}
export async function mergePage(
  query: NotificationQuery,
  loadChats: (query: NotificationQuery) => Promise<Notice[]>,
  local: (q: NotificationQuery) => Page | undefined | Promise<Page | undefined>,
  online: (q: NotificationQuery) => Promise<Page | undefined>,
) {
  const positions: Positions = query.before ? JSON.parse(query.before) : {};
  const pages: SourcePages = {};
  const includeLocal = (!query.origin || query.origin === 'local') && (!query.category || query.category === 'library');

  const includeChat = query.origin !== 'local' && (!query.category || query.category === 'collaboration')
    && query.filter !== 'pending' && query.filter !== 'archived';
  const includeOnline = !query.origin || query.origin === 'online';
  const [saved, chats, hosted] = await Promise.all([
    includeLocal ? local({ ...query, before: positions.local }) : undefined,
    includeChat ? loadChats({ ...query, before: positions.chat }) : undefined,
    includeOnline ? online({ ...query, before: positions.online }) : undefined,
  ]);
  if (includeLocal) pages.local = saved ?? { items: [], version: 0 };
  if (chats) {
    const p = positions.chat,
      i = p?.indexOf('_') ?? -1;
    const before = p && i > 0 ? { time: Date.parse(p.slice(0, i)), id: p.slice(i + 1) } : undefined;
    const items = chats.filter(
      (n) =>
        matchesNotice(n, { ...query, origin: 'chat' }) &&
        (!before || n.time < before.time || (n.time === before.time && n.id < before.id)),
    );
    pages.chat = { items, version: chatVersion(chats) };
  }
  if (includeOnline) pages.online = hosted ?? { items: [], version: 0 };
  return combine(pages, query, positions);
}

/** Reconcile a pinned delta before replacing the snapshot. Refill only when the visible tail has a hole. */
export async function refreshOnline(
  api: <T>(path: string) => Promise<T>,
  previous: Summary,
  cached: Notice[],
  current: Summary,
): Promise<Notice[]> {
  const size = 40;
  if (!current.unread) return [];
  if (previous.version && previous.version <= current.version) {
    const items = new Map(cached.map((n) => [n.id, n]));
    let after = previous.version;
    for (let i = 0; after < current.version && i < 10; i++) {
      const delta = await api<{ items: Notice[]; withdrawn: string[]; next: number }>(
        '/changes?after=' + after + '&through=' + current.version,
      );
      if (delta.next <= after || delta.next > current.version) break;
      for (const row of delta.items) {
        if (row.read || row.archived) items.delete(row.id);
        else items.set(row.id, row);
      }
      for (const id of delta.withdrawn) items.delete(id);
      after = delta.next;
    }
    if (after === current.version && items.size >= Math.min(size, current.unread))
      return [...items.values()].sort(compareNotices).slice(0, size);
  }
  return (await api<Page>('?filter=unread&limit=' + size)).items;
}

export function independentAlert(row: Notice): boolean {
  return (
    row.level === 'urgent' ||
    row.category === 'billing' ||
    row.category === 'security' ||
    row.kind === 'announcement' ||
    row.kind === 'permission' ||
    row.kind === 'waiting_for_input'
  );
}

/** Limit interruptions across successive syncs, independently of inbox rows and unread counts. */
export class DesktopAlertGate {
  private readonly last = new Map<Notice['category'], number>();

  reset() {
    this.last.clear();
  }

  retry(category: Notice['category']) {
    this.last.delete(category);
  }

  groups(rows: Notice[], now: number): Notice[][] {
    const groups: Notice[][] = [];
    const ordinary = new Map<Notice['category'], Notice[]>();
    for (const row of rows) {
      if (independentAlert(row)) {
        groups.push([row]);
        continue;
      }
      const batch = ordinary.get(row.category);
      if (batch) {
        batch.push(row);
        continue;
      }
      const last = this.last.get(row.category);
      if (last !== undefined && now >= last && now - last < 15_000) continue;
      this.last.set(row.category, now);
      ordinary.set(row.category, [row]);
    }
    return [...ordinary.values(), ...groups];
  }
}
