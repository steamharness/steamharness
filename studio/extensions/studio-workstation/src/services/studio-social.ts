import { createHash } from 'node:crypto';
import { accountRequest, matchesStudioAccountScope, responseData, StudioHttpError } from './studio-platform.ts';
import type { InternalAccount, InternalLayerHost, ProjectConnection } from './vscode-types.ts';
import type { UnreadSample } from './im-inbox.ts';
import type { LocalImSocial } from './im-local-social.ts';

interface Snapshot { people: { id: string; name: string; avatarUrl?: string; relation?: string; inviteId?: string }[]; favorites: unknown[]; notices: { id: string; read: boolean; inviteId?: string; avatarUrl?: string; time?: number }[] }

function socialAvatar(src: string | undefined, origin: string): string | undefined {
  if (!src || typeof src !== 'string') return;
  if (src.startsWith('data:image/')) return src;
  const url = URL.parse(src, origin);
  if (url?.origin === origin && !url.username && !url.password) return url.href;
}

async function readSocial<T>(auth: ReturnType<typeof accountRequest>, suffix: string): Promise<T | undefined> {
  try {
    return await responseData<T>(await auth.fetch('/api/studio/social' + suffix));
  } catch (error) {
    if (error instanceof StudioHttpError && error.status === 404) return undefined;
    throw error;
  }
}

async function writeSocial(auth: ReturnType<typeof accountRequest>, body: { action: string; id?: string; count?: number }, signal?: AbortSignal): Promise<void> {
  await responseData(await auth.fetch('/api/studio/social', { method: 'POST', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
  auth.check();
}

async function readAllHostedNotices(auth: ReturnType<typeof accountRequest>): Promise<void> {
  try {
    await writeSocial(auth, { action: 'read-all' });
  } catch (error) {
    if (error instanceof StudioHttpError && error.status === 404) return;
    if (!(error instanceof StudioHttpError) || error.status !== 400) throw error;
    // Older servers accept only per-notice reads. Do not report success if older rows were not returned in the feed.
    const data = await readSocial<Snapshot>(auth, '');
    const ids = data?.notices.filter(notice => !notice.read).slice(0, 100).map(notice => notice.id) ?? [];
    for (let i = 0; i < ids.length; i += 8) {
      await Promise.all(ids.slice(i, i + 8).map(id => writeSocial(auth, { action: 'read', id })));
    }
    if ((await readSocial<{ unread: boolean }>(auth, '/unread'))?.unread) throw new Error('Older Studio notices could not be marked as read');
  }
}

export function registerStudioSocial({ context, vscode, account }: InternalLayerHost, localImSocial?: () => LocalImSocial | undefined) {
  const hostNoticeIds = new WeakMap<LocalImSocial, Set<string>>();
  const checkScope = (expected: unknown) => {
    if (expected !== undefined && !matchesStudioAccountScope(account, expected)) throw new Error('Studio account changed');
  };
  context.subscriptions.push(vscode.commands.registerCommand('studio.hasUnreadNotices', async expected => {
    checkScope(expected);
    const auth = accountRequest(account);
    const data = await readSocial<{ unread: boolean }>(auth, '/unread');
    auth.check();
    checkScope(expected);
    const local = localImSocial?.();
    return data?.unread === true || local?.notices().some(notice => !notice.read && !hostNoticeIds.get(local)?.has(notice.id)) === true;
  }), vscode.commands.registerCommand('studio.getSocialSnapshot', async (q, view, expected) => {
    checkScope(expected);
    const auth = accountRequest(account);
    const keyword = typeof q === 'string' ? q.slice(0, 100) : '';
    const local = localImSocial?.();
    const [host, localPeople] = await Promise.all([
      readSocial<Snapshot>(auth, '?q=' + encodeURIComponent(keyword)),
      view === 'notices' ? undefined : local?.supplemental ? local.people(keyword).catch(() => []) : local?.people(keyword),
    ]);
    auth.check();
    checkScope(expected);
    if (local && localImSocial?.() !== local) throw new Error('IM session changed');
    if (!host && !local) return { unavailable: 'unsupported' };
    const data = host ?? { people: [], favorites: [], notices: [] };
    if (!Array.isArray(data.people) || !Array.isArray(data.favorites) || !Array.isArray(data.notices)) throw new Error('Invalid Studio profile');
    // Older servers include strangers and pending requests in both the list and search results.
    const legacyRequests = new Map(data.people.filter(p => p.relation === 'incoming' && p.inviteId).map(p => ['request:' + p.inviteId, p]));
    const hostIds = new Set(data.notices.map(n => n.id));
    if (local) hostNoticeIds.set(local, hostIds);
    const localNotices = local?.notices() ?? [];
    const localById = new Map(localNotices.map(n => [n.id, n]));
    const notices = [...localNotices.filter(n => !hostIds.has(n.id)), ...data.notices.map(({ avatarUrl, time, ...notice }) => {
      const legacy = legacyRequests.get(notice.id);
      const localNotice = localById.get(notice.id);
      const avatar = socialAvatar(avatarUrl ?? legacy?.avatarUrl, auth.origin) ?? localNotice?.avatarUrl;
      const timestamp = time ?? localNotice?.time;
      return { ...notice, ...(!notice.inviteId && legacy ? { legacyInvite: true } : {}), ...(avatar ? { avatarUrl: avatar } : {}), ...(timestamp ? { time: timestamp } : {}) };
    })];
    const people = local?.supplemental ? [...data.people, ...(localPeople ?? [])] : localPeople ?? data.people;
    return { ...data, notices, people: people.filter(p => p.relation === 'friend').map(p => ({ ...p, avatarUrl: socialAvatar(p.avatarUrl, auth.origin) })) };
  }), vscode.commands.registerCommand('studio.markAllNoticesRead', async expected => {
    checkScope(expected);
    const auth = accountRequest(account);
    const local = localImSocial?.();
    try {
      await local?.readAllNotices();
    } finally {
      auth.check();
      checkScope(expected);
      if (local && localImSocial?.() !== local) throw new Error('IM session changed');
      await readAllHostedNotices(auth);
      auth.check();
      checkScope(expected);
    }
  }), vscode.commands.registerCommand('studio.changeSocial', async raw => {
    const input = raw as { action?: string; id?: string };
    if (typeof input?.action !== 'string' || !['request','accept','remove','accept-invite','decline-invite','unfavorite','read'].includes(input.action) || typeof input.id !== 'string') throw new Error('Invalid social action');
    const auth = accountRequest(account);
    const local = localImSocial?.();
    const noticeId = input.action === 'read' ? input.id : 'request:' + input.id;
    if (local && !hostNoticeIds.get(local)?.has(noticeId) && await local.change(input.action, input.id)) { auth.check(); return; }
    await writeSocial(auth, { action: input.action, id: input.id });
  }));
}

/** The same unread snapshot on two devices creates only one Studio notice. No chat text leaves IM. */
export async function publishUnread(account: InternalAccount, connection: ProjectConnection, count: number, sample: UnreadSample, signal: AbortSignal) {
  const key = createHash('sha256').update(JSON.stringify(Object.entries(sample.unread).sort(([a],[b]) => a.localeCompare(b)))).digest('hex');
  await writeSocial(accountRequest(account, connection), { action: 'im-unread', id: key, count }, AbortSignal.any([signal, AbortSignal.timeout(8000)]));
  return 'im-unread:' + key;
}

export function readHostedImNotice(account: InternalAccount, connection: ProjectConnection, id: string, signal: AbortSignal) {
  return writeSocial(accountRequest(account, connection), { action: 'read', id }, AbortSignal.any([signal, AbortSignal.timeout(8000)]));
}
