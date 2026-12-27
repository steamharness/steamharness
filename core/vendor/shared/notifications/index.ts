/** Wire contract. A target names a resource, never a command, credential or arbitrary URL. */
export const categories = ['store', 'library', 'collaboration', 'system', 'models', 'billing', 'security'] as const;
export type Category = (typeof categories)[number];
export type Origin = 'online' | 'local' | 'chat';
export type Level = 'info' | 'important' | 'urgent';
export const targets = [
  'store-project',
  'submission',
  'review',
  'store',
  'project',
  'members',
  'group',
  'remote',
  'friend',
  'join',
  'im-group',
  'models',
  'plans',
  'orders',
  'payments',
  'devices',
  'security',
  'permissions',
  'run',
  'download',
  'update',
  'chat',
  'account',
] as const;
export type Destination = {
  type: (typeof targets)[number];
  id?: string;
  ref?: string;
  entry?: string;
  session?: string;
};
export type Filter = 'all' | 'unread' | 'pending' | 'archived';
export interface Notice {
  id: string;
  origin: Origin;
  category: Category;
  kind: string;
  level: Level;
  title: string;
  detail: string;
  time: number;
  version: number;
  read: boolean;
  archived: boolean;
  task?: 'open' | 'done';
  target?: Destination;
  /** Only the IM projection is allowed to contribute more than one unread. */
  count?: number;
}
export interface NotificationQuery {
  category?: Category;
  origin?: Origin;
  filter?: Filter;
  q?: string;
  before?: string;
  limit?: number;
}
export type NotificationAction = {
  action: 'read' | 'archive' | 'restore';
  ids?: string[];
  through?: number;
  category?: Category;
  origin?: Origin;
};
export interface Page {
  items: Notice[];
  next?: string;
  version: number;
}
export interface Summary {
  unread: number;
  counts: Partial<Record<Category, number>>;
  latest?: Notice;
  version: number;
}
export const channels = ['desktop', 'push', 'email'] as const;
export type Channel = (typeof channels)[number];
export interface Preferences {
  locale: 'zh-CN' | 'en';
  zone: string;
  minimumLevel?: Level;
  quiet?: { start: string; end: string };
  disabled: Partial<Record<Category, Channel[]>>;
}
export function isCategory(value: unknown): value is Category {
  return typeof value === 'string' && categories.some((id) => id === value);
}
export function isTarget(value: unknown): value is Destination {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const fields = Object.entries(value);
  return (
    fields.some(([k, v]) => k === 'type' && targets.some((id) => id === v)) &&
    fields.every(
      ([k, v]) =>
        k === 'type' ||
        (['id', 'ref', 'entry', 'session'].includes(k) &&
          typeof v === 'string' &&
          /^[\w.:-]{1,256}$/.test(v) &&
          !/^\.+$/.test(v)),
    )
  );
}
export function compareNotices(a: Notice, b: Notice) {
  return b.time - a.time || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}
export function matchesNotice(row: Notice, query: NotificationQuery) {
  if ((query.origin && row.origin !== query.origin) || (query.category && row.category !== query.category))
    return false;
  if (
    (query.filter === 'archived') !== row.archived ||
    (query.filter === 'unread' && row.read) ||
    (query.filter === 'pending' && row.task !== 'open')
  )
    return false;
  const needle = query.q?.trim().toLowerCase();
  return !needle || (row.title + ' ' + row.detail).toLowerCase().includes(needle);
}
export function summarize(items: Notice[], version = 0): Summary {
  const result: Summary = { unread: 0, counts: {}, version };
  for (const row of items) {
    if (row.archived) continue;
    if (!result.latest || compareNotices(row, result.latest) < 0) result.latest = row;
    if (row.read) continue;
    const n = row.origin === 'chat' ? (row.count ?? 1) : 1;
    result.unread += n;
    result.counts[row.category] = (result.counts[row.category] ?? 0) + n;
  }
  return result;
}
export function inQuietHours(preferences: Preferences, at: number): boolean {
  const range = preferences.quiet;
  if (!range || range.start === range.end) return false;
  const now = new Intl.DateTimeFormat('en-GB', {
    timeZone: preferences.zone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(at);
  return range.start < range.end ? range.start <= now && now < range.end : now >= range.start || now < range.end;
}
export function allowsAlert(
  row: Pick<Notice, 'category' | 'level'>,
  preferences: Preferences,
  channel: Channel,
  at: number,
) {
  const levels = { info: 0, important: 1, urgent: 2 };
  return (
    levels[row.level] >= levels[preferences.minimumLevel ?? 'info'] &&
    !preferences.disabled[row.category]?.includes(channel) &&
    (row.level === 'urgent' || !inQuietHours(preferences, at))
  );
}
