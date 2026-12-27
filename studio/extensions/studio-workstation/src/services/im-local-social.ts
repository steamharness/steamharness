import { generatedAvatarUrl } from '../../../../../shared/avatar-fallback/index.ts';
import { postIm } from './im-inbox.ts';
import { imRecord, type StudioImSession } from './im-web-app.ts';
import { botAvatarUrl, botPrefix } from './bot-protocol.mts';

export function createLocalImSocial(session: StudioImSession, signal: AbortSignal) {
  const post = (route: string, params: unknown) =>
    postIm(session, route, params, AbortSignal.any([signal, AbortSignal.timeout(8000)]));
  return {
    async people(keyword: string) {
      if (imRecord(session.binding.bootstrap).studioBotDirectory !== 1) return [];
      const { items } = await post('/im/bots/contacts', { keyword });
      return Array.isArray(items)
        ? items
            .slice(0, 100)
            .map(imRecord)
            .flatMap(({ id, name, avatarUrl }) =>
              typeof id === 'string' && botPrefix.test(id) && typeof name === 'string' && name.trim()
                ? [
                    {
                      id,
                      name: name.slice(0, 100),
                      avatarUrl: botAvatarUrl(avatarUrl) ?? generatedAvatarUrl(id),
                      badge: 'Bot',
                      relation: 'friend' as const,
                    },
                  ]
                : [],
            )
        : [];
    },
    async removeBot(id: string) {
      if (!botPrefix.test(id)) return false;
      await post('/im/bots/unbind', { bot: id });
      return true;
    },
    async requests() {
      const { data } = await post('/im/notifications/list', { limit: 100 });
      if (!Array.isArray(data)) return [];
      return data.map(imRecord).flatMap((row) => {
        const payload = imRecord(row.payload),
          { _id: id, group_id: group } = imRecord(payload.data);
        if (
          row.user_id !== session.userId ||
          payload.subType !== 'im-group-join-request' ||
          payload.state ||
          typeof id !== 'string' ||
          typeof group !== 'string'
        )
          return [];
        return [
          {
            inviteId: id,
            group,
            title: String(payload.title || 'IM').slice(0, 120),
            message: String(payload.content || '').slice(0, 500),
            time: row.create_time,
          },
        ];
      });
    },
  };
}
export type LocalImSocial = ReturnType<typeof createLocalImSocial>;
