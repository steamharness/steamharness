import { createHash, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { generatedAvatarUrl } from '../../../../../shared/avatar-fallback/index.ts';
import { botAvatarUrl, botPrefix } from './bot-protocol.mts';
import { createMosaicCache, customAvatar, layoutMosaic, mosaicMembers, MOSAIC_BACKGROUND, MOSAIC_LIMIT, MOSAIC_SIZE } from './avatar-mosaic.ts';
import { imBackoff } from './im-retry.ts';
import { imRecord, imRequest, type StudioImSession } from './im-web-app.ts';

interface ConversationUnread { count: number; latest?: { time: number; id: string } }
export type Unread = Record<string, ConversationUnread>;
export interface ChatSummary { id: string; title: string; detail: string; time: number; count: number }
interface InboxUnread { chats?: ChatSummary[]; total: number; unread: Unread; latestNotice?: ImMessageNotice; previews?: ImTrayMessage[] }
export interface UnreadSample extends InboxUnread { at: number }
interface ImMessageNotice { id: string; conversation: string; title: string; detail?: string; time: number; read: boolean }
interface ImTrayMessage { title: string; detail?: string; time: number }
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const inboxKey = (server: string, api: string, userId: string) => hash(JSON.stringify([server, api, userId]));

export function newUnreadTotal(previous: Unread, current: Unread): number {
  const rows = Object.entries(current);
  return rows.some(([id, row]) => {
    const old = previous[id];
    if (row.count > (old?.count ?? 0)) return true;
    return row.latest && (!old?.latest || row.latest.time > old.latest.time ||
      (row.latest.time === old.latest.time && row.latest.id !== old.latest.id));
  }) ? rows.reduce((sum, [, row]) => sum + row.count, 0) : 0;
}

export async function readUnread(post: (route: string, body: unknown) => Promise<Record<string, unknown>>, userId: string): Promise<InboxUnread> {
  const current: Unread = Object.create(null);
  const seen = new Set<string>();
  let total = 0;
  let latestNotice: ImMessageNotice | undefined;
  const previews: ImTrayMessage[] = [];
  const chats:NonNullable<InboxUnread['chats']>=[];
  const limit = 100;
  for (let skip = 0; skip < 10_000; skip += limit) {
    const { data } = await post('/im/conversations/list', { type: 'unread', refreshProfiles: false, skip, limit });
    if (!Array.isArray(data) || data.length > limit) throw new Error('Invalid IM unread response');
    for (const value of data) {
      const row = imRecord(value);
      const { id, mute, unread_count: count } = row;
      if (listId(id) && !row.hidden && (row.user_id === undefined || row.user_id === userId) && !seen.has(id) && typeof count === 'number' && Number.isSafeInteger(count) && count > 0) {
        seen.add(id);
        const unreadCount = Math.min(count, 100_000);
        total += unreadCount;
        const latest = conversationNotice(id, row, userId, true);
        const title = latest?.title || conversationTitle(row);
        if (latest || title) {
          previews.push({ title, detail: latest?.detail, time: latest?.time ?? conversationState(row).time ?? 0 });
          previews.sort((a, b) => b.time - a.time);
          previews.length = Math.min(previews.length, 12);
        }
        if (mute === true) continue; // Muted chats stay in the IM conversation list.
        chats.push({id,title:title||'IM',detail:latest?.detail||'',time:latest?.time??conversationState(row).time??0,count:unreadCount});
        current[hash(id)] = { count: unreadCount, ...(latest ? { latest: { id: latest.id, time: latest.time } } : {}) };
        if (latest && (!latestNotice || latest.time > latestNotice.time)) latestNotice = latest;
      }
    }
    if (data.length < limit) break;
  }
  return { total, unread: current, previews, chats, ...(latestNotice ? { latestNotice } : {}) };
}

function incoming(message: Record<string, unknown>, userId: string): boolean {
  return typeof message.from_uid === 'string' && message.from_uid !== userId && !message.is_revoke && !message.is_mute && !message.action;
}

const previewLimit = 240;
const botRunMessageType = 'studio-bot-run';
function messagePreview({ type, body, from_uid }: Record<string, unknown>): string | undefined {
  if (type === botRunMessageType && typeof from_uid === 'string' && botPrefix.test(from_uid)) {
    const { title } = imRecord(body);
    return typeof title === 'string' ? title.trim().slice(0, previewLimit) || undefined : undefined;
  }
  if (type === 'text' && typeof body === 'string') return body.trim().slice(0, previewLimit) || undefined;
  if (type !== 'rich-text' || !Array.isArray(body)) return;
  let preview = '';
  let remaining = 500;
  function collect(nodes: unknown[], depth: number) {
    if (depth > 12) return;
    for (const value of nodes) {
      if (remaining-- <= 0 || preview.length >= previewLimit) break;
      const node = imRecord(value);
      if (node.type === 'text' && typeof node.text === 'string') {
        const available = previewLimit - preview.length;
        preview += node.text.slice(0, available * 6).replace(/&(?:nbsp|ensp|emsp);/g, ' ').slice(0, available);
      } else if (node.name === 'br') preview += ' ';
      else if (Array.isArray(node.children)) collect(node.children, depth + 1);
    }
  }
  collect(body, 0);
  return preview.replace(/\s+/g, ' ').trim() || undefined;
}

type Localize = (messages: readonly [string, string]) => string;

function isStructuredNote(note: string): boolean {
  const value = note.trimStart();
  // Older rows can lack a message type, and their JSON may be cut off mid-object.
  if (/^(?:\{\s*"|\[\s*[\[{])/.test(value)) return true;
  if (!value.startsWith('{') && !value.startsWith('[')) return false;
  try { JSON.parse(value); return true; } catch { return false; }
}

function conversationPreview(row: Record<string, unknown>, time: number | undefined, local: Localize): string {
  const { last_msg_type: type, msgList } = row;
  const note = typeof row.last_msg_note === 'string' ? row.last_msg_note.slice(0, previewLimit) : '';
  // The list also contains history. Use a body only when it matches the summary's latest message.
  const matches = time && Array.isArray(msgList) ? msgList.slice(-10).map(imRecord).filter(message =>
    message.create_time === time && (typeof type !== 'string' || message.type === type)) : [];
  const last = matches.length === 1 ? matches[0] : undefined;
  if (last?.is_mute) return '';
  if (last?.is_revoke || (last?.type ?? type) === 'revoke_msg') return local(['消息已撤回', 'Message recalled']);
  if (last?.type === 'system' && last.action === 'join-group') return local(['有新成员加入群聊', 'New members joined the group']);
  const preview = last && messagePreview(last);
  if ((last?.type ?? type) === botRunMessageType) return local(['Bot 任务', 'Bot run']) + (preview ? ` · ${preview}` : '');
  if (preview) return preview;
  // Explicit text messages may themselves contain JSON, such as a pasted config snippet.
  if (!last && note && (type === 'text' || (typeof type !== 'string' && !isStructuredNote(note)))) return note;
  return last || note || time ? local(['有新消息', 'New message']) : '';
}

function conversationTitle(row: Record<string, unknown>): string {
  const { name, nickname } = imRecord(row.group_id ? row.group_info : row.user_info);
  const title = name ?? nickname;
  return typeof title === 'string' ? title.slice(0, 120) : '';
}

function conversationNotice(id: string, row: Record<string, unknown>, userId: string, includeMuted = false): ImMessageNotice | undefined {
  if (row.hidden || !includeMuted && row.mute === true || !Array.isArray(row.msgList)) return;
  const last = row.msgList.slice(-10).reverse().map(imRecord).find(message =>
    incoming(message, userId) && message.type !== 'revoke_msg' && (message.conversation_id === undefined || message.conversation_id === id));
  if (!last || !listId(last._id) || typeof last.create_time !== 'number' || !Number.isSafeInteger(last.create_time)) return;
  const read = conversationState(row).unread === 0;
  return { id: hash(last._id), conversation: id, title: conversationTitle(row), detail: messagePreview(last), time: last.create_time, read };
}

// Only an authorized incoming message can supply a read notification. The recent-chat
// preview may instead describe a self-send, a system action or a recalled message.
export function chatSummaries(rows: Record<string, unknown>[], userId: string): ChatSummary[] {
  const result: ChatSummary[] = [];
  for (const row of rows) {
    if (!listId(row.id) || (row.user_id !== undefined && row.user_id !== userId)) continue;
    const latest = conversationNotice(row.id, row, userId);
    if (!latest) continue;
    result.push({ id: row.id, title: latest.title || 'IM', detail: latest.detail ?? '', time: latest.time, count: 0 });
  }
  return result;
}

export function inboxEvent(value: unknown, userId: string): 'ready' | 'change' | 'notice' | 'profile' | undefined {
  const frame = imRecord(value);
  if (frame.type === 'ready' && typeof frame.cid === 'string') return 'ready';
  if (frame.type !== 'push') return;
  const payload = imRecord(imRecord(frame.data).payload);
  if (payload.type === 'im-notification') return 'notice';
  if (payload.type === 'im-user-update') {
    const id = imRecord(payload.data)._id;
    return typeof id === 'string' && botPrefix.test(id) ? 'profile' : undefined;
  }
  if (payload.type !== 'im') return;
  const message = imRecord(payload.data);
  if (typeof message.conversation_id !== 'string' || !message.conversation_id) return;
  // Read and mute changes are reconciled from Server as well; the push is an invalidation, not an unread counter.
  if (message.type === 'clear-conversation-unreadCount' || message.type === 'read_msg') return 'change';
  // A group created in the picker also belongs in the creator's recent list.
  if (message.type === 'system' && message.action === 'join-group') return 'change';
  if (incoming(message, userId) || message.type === 'revoke_msg') return 'change';
}

export function postIm(session: StudioImSession, route: string, body: unknown, signal: AbortSignal, deviceId?: string) {
  return imRequest(session.binding.apiBaseUrl + route, {
    method: 'POST', credentials: 'omit', redirect: 'error', signal,
    headers: { Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json', ...(deviceId && { 'X-Device-Id': deviceId }) },
    body: JSON.stringify(body),
  });
}

export async function verifyImSession(session: StudioImSession, signal: AbortSignal): Promise<void> {
  const { userInfo } = await postIm(session, '/auth/me', {}, signal);
  if (imRecord(userInfo)._id !== session.userId) throw Object.assign(new Error('Invalid IM session'), { reason: 'account-unavailable' });
}

function conversationState(row: Record<string, unknown>) {
  const count = row.unread_count;
  return {
    unread: typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : 0,
    ...(typeof row.last_msg_create_time === 'number' && Number.isSafeInteger(row.last_msg_create_time) && row.last_msg_create_time > 0 ? { time: row.last_msg_create_time } : {}),
    pinned: row.pinned === true, starred: row.is_star === true, muted: row.mute === true,
  };
}

async function imList(session: StudioImSession, route: string, input: Record<string, unknown>, signal: AbortSignal, limit = 100) {
  const { data } = await postIm(session, route, { ...input, limit }, signal);
  if (!Array.isArray(data) || data.length > limit) throw new Error('Invalid IM list response');
  return data.map(imRecord);
}

async function allImRows(session: StudioImSession, route: string, input: Record<string, unknown>, signal: AbortSignal) {
  const limit = 100, rows: Record<string, unknown>[] = [];
  for (let skip = 0; skip < 10_000; skip += limit) {
    const page = await imList(session, route, { ...input, skip }, signal, limit);
    rows.push(...page);
    if (page.length < limit) break;
  }
  return rows;
}

function listId(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.length <= 256; }

export type ImSearchSection = 'users' | 'groups' | 'history' | 'favorites';
interface ImSearchHit {
  id: string; name: string; detail?: string; avatarUrl?: string; group?: boolean;
  count?: number; time?: number; conversation?: string; badge?: string;
}

/** Return display fields only. Full message bodies and file links stay in the authenticated chat. */
export async function searchImInbox(session: StudioImSession, signal: AbortSignal, kind: ImSearchSection, keyword: string, skip: number) {
  const limit = 12;
  const paths = { users: '/im/users/list', groups: '/im/groups/list', history: '/im/search/conversations', favorites: '/im/favorites/list' };
  const query = { keyword, skip, limit, ...(kind === 'groups' && { mine: true }), ...(kind === 'history' && { kind: 'message' }) };
  const result = await postIm(session, paths[kind], query, signal);
  if (!Array.isArray(result.data) || result.data.length > limit) throw new Error('Invalid search response');
  const rows = result.data.map(imRecord);
  const items: ImSearchHit[] = [];
  const pictures = AbortSignal.any([signal, AbortSignal.timeout(1400)]);
  await Promise.all(rows.map(async (row, index) => {
    if (kind === 'favorites') {
      const { title, summary, source } = imRecord(row.snapshot);
      if (!listId(row._id)) return;
      const name = [title, summary, source].find(v => typeof v === 'string' && v);
      if (typeof name !== 'string') return;
      items[index] = { id: row._id, name: name.slice(0, 2000),
        detail: typeof summary === 'string' && summary !== name ? summary.slice(0, 4000) : undefined,
        conversation: listId(row.conversation_id) ? row.conversation_id : undefined,
        time: typeof row.create_time === 'number' ? row.create_time : undefined };
      return;
    }
    const history = kind === 'history';
    const group = kind === 'groups' || history && !!row.group_id;
    const id = history ? row.id : row._id;
    if (!listId(id) || (kind === 'users' && id === session.userId)) return;
    const profile = history ? imRecord(group ? row.group_info : row.user_info) : row;
    const name = history ? row.title : group ? row.name : row.nickname;
    const peer = history ? row.friend_uid : id;
    const bot = !group && typeof peer === 'string' && botPrefix.test(peer);
    const hit: ImSearchHit = { id, group, name: typeof name === 'string' && name ? name.slice(0, 120) : id,
      ...(bot && { badge: 'Bot' }) };
    if (history) {
      if (typeof row.count !== 'number' || !Number.isSafeInteger(row.count) || row.count < 1) return;
      hit.count = row.count;
      const match = Array.isArray(row.msgList) && row.msgList.map(imRecord).findLast(m =>
        !m.is_revoke && !m.is_mute && messagePreview(m)?.toLowerCase().includes(keyword.toLowerCase()));
      // The last ten messages often do not contain an older hit. Fetch only visible snippets.
      const latest = match || (index < 3 ? (await imList(session, '/im/messages/list', { conversation_id: id, keyword }, signal, 1).catch(() => []))[0] : undefined);
      if (latest && latest.conversation_id === id && !latest.is_revoke && !latest.is_mute) {
        hit.detail = messagePreview(latest);
        if (typeof latest.create_time === 'number') hit.time = latest.create_time;
      }
    } else if (group) {
      if (typeof row.member_count === 'number') hit.count = row.member_count;
    } else {
      const field = [row.username, row.email, id].find(v => typeof v === 'string' && v.toLowerCase().includes(keyword.toLowerCase()));
      if (typeof field === 'string' && field !== name) hit.detail = field.slice(0, 150);
    }
    const src = imRecord(row.avatar_file || profile.avatar_file).url;
    if (bot) hit.avatarUrl = botAvatarUrl(typeof src === 'string' ? src : undefined);
    else if (index < 3 && typeof src === 'string' && src) hit.avatarUrl = await resolveImAvatar(session, pictures, src, tileMaxBytes);
    else if (index < 3 && group && listId(profile._id)) hit.avatarUrl = await resolveGroupMosaic(session, pictures, profile._id, profile.member_count).catch(() => undefined);
    items[index] = hit;
  }));
  return { items: items.filter(Boolean), more: typeof result.hasMore === 'boolean' ? result.hasMore : rows.length === limit, next: skip + rows.length };
}

const sessionMosaics = new WeakMap<StudioImSession, ReturnType<typeof createMosaicCache<string>>>();
const tileMaxBytes = 256 * 1024;
const attribute = (value: string) => value.replace(/[&"<>]/g, char => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[char]!);

function resolveGroupMosaic(session: StudioImSession, signal: AbortSignal, groupId: string, memberCount: unknown) {
  let mosaics = sessionMosaics.get(session);
  if (!mosaics) sessionMosaics.set(session, mosaics = createMosaicCache());
  const key = JSON.stringify([groupId, typeof memberCount === 'number' ? memberCount : null]);
  return mosaics(key, async () => {
    if (signal.aborted) return;
    const members = mosaicMembers(await imList(session, '/im/groups/members', { group_id: groupId }, signal, MOSAIC_LIMIT));
    if (!members.length) return;
    const tiles = layoutMosaic(members);
    const sources = new Map<string, Promise<string | undefined>>();
    const cells = await Promise.all(tiles.map(async ({ url, id, size, x, y, color, label }, i) => {
      let image: string | undefined;
      if (url && botPrefix.test(id)) image = botAvatarUrl(url);
      else if (url) {
        if (!sources.has(url)) sources.set(url, resolveImAvatar(session, signal, url, tileMaxBytes));
        image = await sources.get(url);
      }
      const box = `x="${x}" y="${y}" width="${size}" height="${size}"`;
      const fallback = `<text x="${x + size / 2}" y="${y + size / 2}" text-anchor="middle" dominant-baseline="central" font-family="sans-serif" font-weight="600" font-size="${size * 0.56}" fill="#fff">${attribute(label)}</text>`;
      // A decoded portrait covers the initial, even if its background is transparent.
      // An undecodable feImage has no alpha, so it leaves the initial visible.
      const portrait = image ? [
        `<filter id="p${i}" ${box} filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">`,
        `<feImage ${box} preserveAspectRatio="xMidYMid slice" href="${attribute(image)}" result="portrait"/>`,
        `<feMorphology in="portrait" operator="dilate" radius="${Math.ceil(size)}"/>`,
        '<feComponentTransfer result="present"><feFuncA type="linear" slope="255"/></feComponentTransfer>',
        `<feFlood flood-color="${color}" result="matte"/>`,
        '<feComposite in="matte" in2="present" operator="in" result="portrait-background"/>',
        '<feComposite in="portrait" in2="portrait-background" operator="over"/>',
        '</filter>',
        `<rect ${box} filter="url(#p${i})"/>`,
      ].join('') : '';
      return `<rect ${box} fill="${color}"/>${fallback}${portrait}`;
    }));
    // Studio already renders data images; compose locally without forwarding signed URLs.
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${MOSAIC_SIZE}" height="${MOSAIC_SIZE}"><rect width="100%" height="100%" fill="${MOSAIC_BACKGROUND}"/>${cells.join('')}</svg>`;
    return 'data:image/svg+xml,' + encodeURIComponent(svg);
  });
}

// Group membership is independent of the recent list (which also omits hidden chats).
export async function readImDirectory(session: StudioImSession, signal: AbortSignal, unnamed: string) {
  const [groups, conversations] = await Promise.all([
    allImRows(session, '/im/groups/list', { mine: true }, signal),
    allImRows(session, '/im/conversations/list', {}, signal),
  ]);
  const distinct = new Map(groups.filter(group => listId(group._id)).map(group => [group._id as string, group]));
  const entries = [...distinct];
  const directory = [];
  const mosaicSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  for (let i = 0; i < entries.length; i += 6) {
    directory.push(...await Promise.all(entries.slice(i, i + 6).map(async ([id, group]) => {
      const url = customAvatar(imRecord(group.avatar_file).url);
      return { id, conversation: 'group_' + id, name: typeof group.name === 'string' && group.name ? group.name.slice(0, 120) : unnamed,
        avatarUrl: url ? await resolveImAvatar(session, signal, url) : await resolveGroupMosaic(session, mosaicSignal, id, group.member_count),
        members: typeof group.member_count === 'number' && Number.isSafeInteger(group.member_count) ? group.member_count : undefined };
    })));
  }
  return { groups: directory, conversations: conversations.flatMap(row => listId(row.id) && !row.hidden ? [{ id: row.id,
    peerId: !row.group_id && listId(row.friend_uid) ? row.friend_uid : undefined, ...conversationState(row),
  }] : []) };
}

export interface RecentPage {
  items: (ReturnType<typeof conversationState> & { id: string; group: boolean; name: string; preview: string; badge?: string; avatarUrl?: string })[];
  latestNotice?: ImMessageNotice;
}
export type RecentConversations = ReturnType<typeof recentConversations>;

// Keep a small, contiguous tail for first paint. Attachments, file URLs, profile
// records, and credentials never enter the persisted preview.
export function recentConversations(data: Record<string, unknown>[], owner: string) {
  let remaining = 64_000;
  return data.slice(0, 30).flatMap(row => {
    if (row.hidden || !listId(row.id) || row.user_id !== owner) return [];
    const group = listId(row.group_id) ? row.group_id : '';
    const peer = !group && listId(row.friend_uid) ? row.friend_uid : '';
    if (!group && !peer) return [];
    const name = conversationTitle(row);
    const state = conversationState(row);
    const msgList = [];
    for (const raw of Array.isArray(row.msgList) ? row.msgList.slice(-10).reverse() : []) {
      const m = imRecord(raw);
      if (m.conversation_id !== row.id || !listId(m._id) || !listId(m.from_uid) || m.type !== 'text' ||
          m.is_mute || typeof m.body !== 'string' || m.body.length > 4096 || !Number.isSafeInteger(m.create_time) || !Number.isSafeInteger(m.update_time)) break;
      const message = { _id: m._id, conversation_id: row.id, from_uid: m.from_uid, type: 'text',
        body: m.is_revoke ? '' : m.body, is_revoke: !!m.is_revoke, is_read: !!m.is_read,
        create_time: m.create_time, update_time: m.update_time, nickname: typeof m.nickname === 'string' ? m.nickname.slice(0, 120) : undefined };
      const size = JSON.stringify(message).length;
      if (size > remaining) break;
      remaining -= size;
      msgList.unshift(message);
    }
    return [{ id: row.id, user_id: owner, group_id: group, friend_uid: peer,
      ...(group ? { group_info: { _id: group, name } } : { user_info: { _id: peer, nickname: name } }),
      pinned: state.pinned, is_star: state.starred, mute: state.muted, unread_count: state.unread,
      last_msg_create_time: state.time, msgList }];
  });
}

export interface ChatHistoryPage {
  rows: ChatSummary[];
  next?: number;
  // IM orders pinned conversations first, then by the last message (which can be a self-send).
  // An unseen incoming message cannot be newer than the last unpinned conversation on this page.
  ceiling?: number;
}

function historyPage(data: Record<string, unknown>[], owner: string, limit: number, skip = 0): ChatHistoryPage {
  const last = data.at(-1);
  return {
    rows: chatSummaries(data, owner),
    next: data.length === limit && skip + limit < 10_000 ? skip + limit : undefined,
    ceiling: last && !last.pinned ? conversationState(last).time : undefined,
  };
}

export async function readOlderChatSummaries(session: StudioImSession, signal: AbortSignal, skip: number): Promise<ChatHistoryPage> {
  const limit = 100;
  const data = await imList(session, '/im/conversations/list', { refreshProfiles: false, skip }, signal, limit);
  return historyPage(data, session.userId, limit, skip);
}

/** Never expose IM tokens or signed file URLs to the workbench. */
export async function readRecentImChats(session: StudioImSession, signal: AbortSignal, unnamed: string, local: Localize = messages => messages[1],
  onPage?: (page: RecentPage, chats: RecentConversations, history: ChatHistoryPage) => void, refreshProfiles = true): Promise<RecentPage> {
  const limit = 30;
  const data = await imList(session, '/im/conversations/list', { refreshProfiles }, signal, limit);
  let latestNotice: ImMessageNotice | undefined;
  const rows = data.flatMap(row => {
    if (row.hidden || !listId(row.id) || row.user_id !== undefined && row.user_id !== session.userId) return [];
    const notice = conversationNotice(row.id, row, session.userId);
    if (notice && (!latestNotice || notice.time > latestNotice.time)) latestNotice = notice;
    const profile = row.group_id ? imRecord(row.group_info) : imRecord(row.user_info);
    const name = profile.name ?? profile.nickname;
    const groupId = listId(row.group_id) ? row.group_id : undefined;
    const avatar = groupId ? customAvatar(imRecord(profile.avatar_file).url) : imRecord(profile.avatar_file).url;
    const peer = profile._id ?? row.friend_uid;
    const state = conversationState(row);
    return [{
      id: row.id, group: !!row.group_id, ...(typeof peer === 'string' && !groupId && botPrefix.test(peer) ? { badge: 'Bot' } : {}),
      ...state,
      name: typeof name === 'string' && name ? name.slice(0, 120) : unnamed,
      preview: conversationPreview(row, state.time, local),
      avatar: typeof avatar === 'string' ? avatar : undefined,
      peer: !row.group_id && typeof peer === 'string' ? peer : undefined,
      groupId, memberCount: profile.member_count,
    }];
  });
  onPage?.({ items: rows.map(({ avatar, peer, groupId, memberCount, ...item }) => item), latestNotice }, recentConversations(data, session.userId),
    historyPage(data, session.userId, limit));
  const sources = new Set(rows.flatMap(row => row.avatar && !(row.peer && botPrefix.test(row.peer)) ? [row.avatar] : []));
  const mosaicSignal = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  const avatars = new Map([...sources].map(src => [src, resolveImAvatar(session, signal, src)] as const));
  const items = await Promise.all(rows.map(async ({ avatar, peer, groupId, memberCount, ...row }) => {
    const bot = !!peer && botPrefix.test(peer);
    const avatarUrl = bot ? botAvatarUrl(avatar) : avatar ? await avatars.get(avatar) || generatedAvatarUrl(peer)
      : groupId ? await resolveGroupMosaic(session, mosaicSignal, groupId, memberCount) : generatedAvatarUrl(peer);
    return { ...row, ...(avatarUrl ? { avatarUrl } : {}) };
  }));
  return { items, latestNotice };
}

const maxAvatarBytes = 2 * 1024 * 1024;

export async function resolveImAvatar(session: StudioImSession, signal: AbortSignal, src: string, maxBytes = maxAvatarBytes): Promise<string | undefined> {
  if (src.startsWith('data:')) {
    return src.length <= 4 * Math.ceil(maxBytes / 3) + 64 && /^data:image\/(?:svg\+xml|png|jpe?g|webp|gif|avif)(?:;base64)?,./s.test(src) ? src : undefined;
  }
  try {
    let absolute: URL;
    if (/^im-file:\/\/[a-f0-9]{24}$/.test(src)) {
      const result = await postIm(session, '/files/urls', { fileList: [src] }, signal);
      const entry = Array.isArray(result.fileList) ? result.fileList.map(imRecord).find(value => value.fileID === src) : undefined;
      if (typeof entry?.tempFileURL !== 'string') return undefined;
      const api = new URL(session.binding.apiBaseUrl);
      absolute = new URL(entry.tempFileURL, api);
      if (absolute.origin !== api.origin) return undefined;
      const content = `/files/content/${src.slice('im-file://'.length)}`;
      // The IM service returns /api/... even when mounted under /s/<space>/api.
      if (absolute.pathname === '/api' + content) absolute.pathname = api.pathname + content;
      if (absolute.pathname !== api.pathname + content) return undefined;
    } else {
      const account = new URL(session.binding.accountUrl);
      absolute = new URL(src, account.origin);
      if (absolute.origin !== account.origin || !/^\/storage\/avatars\/[a-f0-9-]{1,64}\/[a-f0-9]{64}\.(?:png|jpe?g|webp|gif)$/i.test(absolute.pathname)) return undefined;
    }
    if (absolute.username || absolute.password || absolute.hash) return undefined;
    const response = await fetch(absolute, { credentials: 'omit', redirect: 'error', signal });
    const type = response.headers.get('content-type')?.split(';')[0] ?? '';
    if (!response.ok || !response.body || !/^image\/(?:png|jpeg|webp|gif|svg\+xml|avif)$/.test(type) || Number(response.headers.get('content-length')) > maxBytes) {
      await response.body?.cancel(); return undefined;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > maxBytes) return undefined;
      chunks.push(chunk);
    }
    return size ? `data:${type};base64,${Buffer.concat(chunks, size).toString('base64')}` : undefined;
  } catch { return undefined; }
}

/** Runs without a webview. Reconcile unread counts on push, reconnect, and occasionally if a push was missed. */
export function monitorImInbox(options: {
  session: StudioImSession;
  signal: AbortSignal;
  onUnread(sample: UnreadSample): Promise<void>;
  onNotices?(): void;
  onBotProfileChanged?(): void;
  onHealthy?(): void;
  onExpired(): void;
  timings?: { handshakeMs?: number; pingMs?: number; pongMs?: number; retryMs?: number; readIntervalMs?: number; debounceMs?: number; renewRetryMs?: number };
}): () => void {
  const { session, signal, timings = {} } = options;
  if (signal.aborted) return () => {};
  const deviceId = randomUUID();
  const post = (route: string, body: unknown, requestSignal: AbortSignal) => postIm(session, route, body, requestSignal, deviceId);
  let socket: WebSocket | undefined, reconnect: ReturnType<typeof setTimeout> | undefined;
  let disposeSocket: (() => void) | undefined, debounce: ReturnType<typeof setTimeout> | undefined;
  let renewal: ReturnType<typeof setTimeout> | undefined;
  let reading = false, readAgain = false, expired = false;
  const connectBackoff = imBackoff(timings.retryMs ?? 1_000, 30_000);
  const renewBackoff = imBackoff(timings.renewRetryMs ?? 2_000, 30_000);
  const stop = () => {
    clearTimeout(reconnect); clearTimeout(debounce); clearTimeout(renewal); clearInterval(interval);
    signal.removeEventListener('abort', stop);
    disposeSocket?.();
  };
  const current = () => !signal.aborted && !expired;
  const expire = () => {
    if (!current()) return;
    expired = true; stop(); options.onExpired();
  };
  const rejected = (error: unknown) => imRecord(error).reason === 'account-unavailable';
  let profileDirty = false;
  const read = async () => {
    if (!current()) return;
    if (Date.now() >= session.expiresAt) { expire(); return; }
    if (profileDirty) { profileDirty = false; options.onBotProfileChanged?.(); }
    if (reading) { readAgain = true; return; }
    reading = true;
    try {
      const at = Date.now();
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
      const unread = await readUnread((route, body) => post(route, body, requestSignal), session.userId);
      if (current()) {
        options.onHealthy?.();
        await options.onUnread({ at, ...unread });
      }
    } catch (error) { if (rejected(error)) expire(); }
    finally {
      reading = false;
      if (readAgain && current()) { readAgain = false; scheduleRead(); }
    }
  };
  const scheduleRead = () => {
    if (!current() || debounce) return;
    debounce = setTimeout(() => { debounce = undefined; void read(); }, timings.debounceMs ?? 750).unref();
  };
  const reconnectLater = () => {
    if (!current() || reconnect) return;
    reconnect = setTimeout(() => { reconnect = undefined; connect(); }, connectBackoff.next()).unref();
  };
  const connect = () => {
    if (!current() || socket) return;
    if (Date.now() >= session.expiresAt) { expire(); return; }
    const url = new URL(session.binding.apiBaseUrl + '/im/socket');
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    let ws: WebSocket;
    try { ws = new WebSocket(url, { handshakeTimeout: 10_000, maxPayload: 2_000_000, perMessageDeflate: false }); }
    catch { reconnectLater(); return; }
    socket = ws;
    const isCurrent = () => current() && socket === ws;
    let ready = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let ping: ReturnType<typeof setTimeout> | undefined;
    disposeSocket = () => {
      clearTimeout(deadline); clearTimeout(ping);
      socket = undefined; disposeSocket = undefined;
      ws.terminate();
    };
    const lost = () => {
      if (!isCurrent()) return;
      disposeSocket?.(); reconnectLater();
      // Failed upgrades should not trigger an extra HTTP request on every retry.
      if (ready) scheduleRead();
    };
    const schedulePing = () => {
      ping = setTimeout(() => {
        if (!isCurrent()) return;
        try {
          deadline = setTimeout(lost, timings.pongMs ?? 10_000).unref();
          ws.ping(undefined, undefined, error => { if (error) lost(); });
        } catch { lost(); }
      }, timings.pingMs ?? 30_000).unref();
    };
    ws.on('error', lost);
    ws.on('close', code => {
      if (!isCurrent()) return;
      if (code === 4401) scheduleRead(); // Let the authenticated HTTP endpoint confirm expiry.
      lost();
    });
    ws.on('open', () => {
      if (!isCurrent()) return;
      // Server-side authentication can take up to 15 seconds after the upgrade.
      deadline = setTimeout(lost, timings.handshakeMs ?? 20_000).unref();
      try { ws.send(JSON.stringify({ type: 'auth', token: session.token, deviceId }), error => { if (error) lost(); }); }
      catch { lost(); }
    });
    ws.on('pong', () => {
      if (!isCurrent() || !ready || !deadline) return;
      clearTimeout(deadline); deadline = undefined;
      connectBackoff.reset();
      schedulePing();
    });
    ws.on('message', (raw, binary) => {
      if (!isCurrent() || binary) return;
      let value: unknown;
      try { value = JSON.parse(raw.toString()); } catch { return; }
      const kind = inboxEvent(value, session.userId);
      if (kind === 'ready' && !ready) {
        ready = true;
        clearTimeout(deadline); deadline = undefined;
        schedulePing(); scheduleRead();
      } else if (kind === 'notice' && ready) {
        options.onNotices?.(); scheduleRead();
      } else if (kind === 'profile' && ready) {
        profileDirty = true; scheduleRead();
      } else if (kind === 'change' && ready) scheduleRead();
    });
  };
  const renew = async () => {
    if (!current()) return;
    if (Date.now() >= session.expiresAt) { expire(); return; }
    try {
      const body = await post('/auth/refresh', {}, AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
      if (!current()) return;
      const next = imRecord(body.newToken);
      if (next.token !== session.token || typeof next.tokenExpired !== 'number' || !Number.isSafeInteger(next.tokenExpired) ||
          next.tokenExpired <= Math.max(Date.now(), session.expiresAt)) throw new Error('Invalid IM renewal response');
      session.expiresAt = next.tokenExpired;
      session.binding.bootstrap = { ...imRecord(session.binding.bootstrap), ...body };
      renewBackoff.reset();
      scheduleRenewal();
    } catch (error) {
      if (rejected(error)) expire();
      else if (current()) scheduleRenewal(renewBackoff.next());
    }
  };
  const scheduleRenewal = (retry?: number) => {
    const remaining = session.expiresAt - Date.now();
    const wait = retry === undefined ? remaining - Math.min(60_000, remaining / 2) : Math.min(remaining, retry);
    renewal = setTimeout(() => void renew(), Math.max(0, Math.min(2 ** 31 - 1, wait))).unref();
  };
  const interval = setInterval(scheduleRead, timings.readIntervalMs ?? 90_000).unref();
  signal.addEventListener('abort', stop, { once: true });
  scheduleRenewal(); connect(); scheduleRead();
  return scheduleRead;
}
