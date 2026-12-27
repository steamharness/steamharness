import { botPrefix } from './bot-protocol.mts';
import { accountRequest, matchesStudioAccountScope, responseData } from './studio-platform.ts';
import type { InternalLayerHost } from './vscode-types.ts';
import type { LocalImSocial } from './im-local-social.ts';

interface Snapshot {
  people: { id: string; name: string; avatarUrl?: string; relation: string }[];
  favorites: unknown[];
  requests: { inviteId: string; title: string; avatarUrl?: string; time: number; message: string }[];
}
function socialAvatar(src: string | undefined, origin: string) {
  if (!src || typeof src !== 'string') return;
  if (src.startsWith('data:image/')) return src;
  const url = URL.parse(src, origin);
  if (url?.origin === origin && !url.username && !url.password) return url.href;
}
export function registerStudioSocial(
  { context, vscode, account }: InternalLayerHost,
  localImSocial?: () => LocalImSocial | undefined,
) {
  const path = '/api/studio/social';
  context.subscriptions.push(
    vscode.commands.registerCommand('studio.getSocialSnapshot', async (q, view, expected) => {
      const auth = accountRequest(account);
      if (expected !== undefined && !matchesStudioAccountScope(account, expected))
        throw new Error('Studio account changed');
      const keyword = typeof q === 'string' ? q.slice(0, 100) : '';
      const local = localImSocial?.();
      const [host, people, requests] = await Promise.all([
        auth.fetch(path + '?q=' + encodeURIComponent(keyword)).then((r) => responseData<Snapshot>(r)),
        view === 'requests' ? undefined : local?.people(keyword).catch(() => []),
        !keyword ? local?.requests().catch(() => []) : undefined,
      ]);
      auth.check();
      if (local && local !== localImSocial?.()) throw new Error('IM session changed');
      if (!Array.isArray(host.people) || !Array.isArray(host.favorites) || !Array.isArray(host.requests))
        throw new Error('Invalid Studio profile');
      return {
        favorites: host.favorites,
        people: [
          ...host.people
            .filter((p) => p.relation === 'friend')
            .map((p) => ({ ...p, avatarUrl: socialAvatar(p.avatarUrl, auth.origin) })),
          ...(people ?? []),
        ],
        requests: [
          ...host.requests.map((p) => ({ ...p, avatarUrl: socialAvatar(p.avatarUrl, auth.origin) })),
          ...(requests ?? []),
        ],
      };
    }),
    vscode.commands.registerCommand('studio.changeSocial', async (raw) => {
      const input = raw as { action?: string; id?: string };
      if (
        typeof input?.action !== 'string' ||
        !['request', 'accept', 'remove', 'accept-invite', 'decline-invite', 'unfavorite'].includes(input.action) ||
        typeof input.id !== 'string'
      )
        throw new Error('Invalid social action');
      const auth = accountRequest(account);
      if (input.action === 'remove' && botPrefix.test(input.id)) {
        const local = localImSocial?.();
        if (!local || !(await local.removeBot(input.id))) throw new Error('IM session unavailable');
        auth.check();
        return;
      }
      const result = await responseData(
        await auth.fetch(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: input.action, id: input.id }),
        }),
      );
      auth.check();
      return result;
    }),
  );
}
