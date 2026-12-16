import { generatedAvatarUrl } from '../../../../../shared/avatar-fallback/index.ts';
import { postIm, resolveImAvatar } from './im-inbox.ts';
import { imRecord, type StudioImSession } from './im-web-app.ts';
import { botAvatarUrl, botPrefix } from './bot-protocol.mts';

const loopback = (url: string) => ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname);
const validId = (value: unknown): value is string => typeof value === 'string' && /^[\w.:-]{1,128}$/.test(value);

export interface LocalImRequest {
  id: string;
  inviteId: string;
  title: string;
  source: 'studio';
  read: boolean;
  avatarUrl?: string;
  time?: number;
}

interface RequestAvatar { url?: string; retryAt: number }
interface Request { notice: LocalImRequest; notificationIds: string[]; avatar?: RequestAvatar }

/** Older local function packages keep social data in the IM space itself. */
export function createLocalImSocial(session: StudioImSession, signal: AbortSignal, onAvatarChanged: () => void) {
  const { accountUrl, apiBaseUrl, bootstrap } = session.binding;
  const supplemental = imRecord(bootstrap).studioSocial === 'host' && imRecord(bootstrap).studioBotDirectory === 1;
  if (!supplemental && (!loopback(accountUrl) || !loopback(apiBaseUrl) || imRecord(bootstrap).studioSocial === 'host')) return;

  let requests = new Map<string, Request>();
  let avatars = new Map<string, RequestAvatar>(), downloading = 0;
  function loadAvatars() {
    if (signal.aborted) return;
    for (const [src, avatar] of avatars) {
      if (downloading >= 4) break;
      if (performance.now() < avatar.retryAt) continue;
      avatar.retryAt = Infinity;
      downloading++;
      void resolveImAvatar(session, AbortSignal.any([signal, AbortSignal.timeout(5000)]), src).then(url => {
        if (signal.aborted || avatars.get(src) !== avatar) return;
        if (url) {
          avatar.url = url;
          onAvatarChanged();
        } else avatar.retryAt = performance.now() + 30_000;
      }).finally(() => { downloading--; loadAvatars(); });
    }
  }
  const post = async (route: string, input: unknown) => {
    signal.throwIfAborted();
    const result = await postIm(session, route, input, AbortSignal.any([signal, AbortSignal.timeout(8000)]));
    signal.throwIfAborted();
    return result;
  };
  return {
    supplemental,
    sync(rows: unknown[]) {
      if (supplemental) return;
      const next = new Map<string, Request>();
      const nextAvatars = new Map<string, RequestAvatar>();
      const handled = new Set<string>();
      // Notifications arrive newest first; re-submitting one invitation can create multiple rows.
      for (const value of rows) {
        const row = imRecord(value), payload = imRecord(row.payload), data = imRecord(payload.data), inviteId = data._id;
        if (row.user_id !== session.userId || payload.subType !== 'im-friend-invite' || !validId(row._id) || !validId(inviteId)) continue;
        const existing = next.get(inviteId);
        if (existing) {
          if (payload.state === false) existing.notificationIds.push(row._id);
          continue;
        }
        if (handled.has(inviteId)) continue;
        handled.add(inviteId);
        if (payload.state !== false || typeof payload.title !== 'string' || !payload.title.trim()) continue;
        const sender = validId(data.from_uid) ? data.from_uid : validId(payload.unique) ? payload.unique : undefined;
        const avatarUrl = generatedAvatarUrl(sender);
        const src = imRecord(payload.avatar_file).url;
        let avatar: RequestAvatar | undefined;
        if (typeof src === 'string' && src) {
          avatar = nextAvatars.get(src) ?? avatars.get(src) ?? { retryAt: 0 };
          nextAvatars.set(src, avatar);
        }
        const time = typeof row.create_time === 'number' && Number.isSafeInteger(row.create_time) && row.create_time > 0 ? row.create_time : undefined;
        next.set(inviteId, { notice: { id: 'request:' + inviteId, inviteId, title: payload.title.slice(0, 120), source: 'studio', read: row.is_read === true, ...(avatarUrl ? { avatarUrl } : {}), ...(time ? { time } : {}) }, notificationIds: [row._id], avatar });
      }
      requests = next; avatars = nextAvatars;
      // Publish the notice immediately; successful images invalidate it separately.
      loadAvatars();
    },
    notices: () => Array.from(requests.values(), ({ notice, avatar }) => avatar?.url ? { ...notice, avatarUrl: avatar.url } : notice),
    async people(keyword: string) {
      if (supplemental) {
        const {items} = await post('/im/bots/contacts', { keyword });
        if (!Array.isArray(items)) throw new Error('Invalid IM bot directory');
        return items.slice(0,100).map(imRecord).flatMap(({ id, name, avatarUrl }) => typeof id === 'string' && botPrefix.test(id) && typeof name === 'string'
          ? [{ id, name, avatarUrl: botAvatarUrl(avatarUrl), relation: 'friend', badge: 'Bot' }] : []);
      }
      const { data } = await post('/im/contacts/list', { keyword, limit: 100 });
      if (!Array.isArray(data)) throw new Error('Invalid IM contacts response');
      return data.slice(0, 100).flatMap(value => {
        const row = imRecord(value), profile = imRecord(Array.isArray(row.friend_uid) ? row.friend_uid[0] : undefined);
        const id = profile._id, name = profile.nickname || profile.username;
        return row.user_id === session.userId && validId(id) && typeof name === 'string' ? [{ id, name: name.slice(0, 120), avatarUrl: generatedAvatarUrl(id), relation: 'friend' }] : [];
      });
    },
    async readAllNotices() {
      if (supplemental) return;
      const readIds = new Set<string>();
      const limit = 100;
      for (let skip = 0; ; skip += limit) {
        const { data } = await post('/im/notifications/list', { limit, skip });
        if (!Array.isArray(data) || data.length > limit) throw new Error('Invalid IM notification response');
        const ids: string[] = [];
        for (const value of data) {
          const row = imRecord(value), payload = imRecord(row.payload);
          if (row.user_id !== session.userId || !validId(row._id) || readIds.has(row._id) || payload.subType !== 'im-friend-invite' || payload.state !== false) continue;
          if (row.is_read !== true) ids.push(row._id);
          readIds.add(row._id);
        }
        if (ids.length) await post('/im/notifications/update', { ids, is_read: true });
        if (data.length < limit) break;
        if (skip + limit >= 10_000) throw new Error('Too many legacy IM notifications');
      }
      for (const request of requests.values()) {
        if (!request.notice.read && request.notificationIds.every(id => readIds.has(id))) {
          request.notice = { ...request.notice, read: true };
        }
      }
    },
    async change(action: string, id: string) {
      if (supplemental) {
        if (action !== 'remove' || !botPrefix.test(id)) return false;
        await post('/im/bots/unbind',{bot:id});return true;
      }
      if (action === 'accept-invite' || action === 'decline-invite') {
        if (!requests.has(id)) return false;
        const result = await post('/im/contacts/respond', { invite_id: id, accept: action === 'accept-invite' });
        if (!Number.isInteger(result.updated)) throw new Error('Invalid IM invitation response');
        requests.delete(id);
        return true;
      }
      if (action === 'read' && id.startsWith('request:')) {
        const request = requests.get(id.slice('request:'.length));
        if (!request) return false;
        await post('/im/notifications/update', { ids: request.notificationIds, is_read: true });
        request.notice = { ...request.notice, read: true };
        return true;
      }
      if (action === 'remove' && validId(id)) {
        await post('/im/contacts/remove', { friend_uid: id });
        return true;
      }
      return false;
    },
  };
}

export type LocalImSocial = NonNullable<ReturnType<typeof createLocalImSocial>>;
