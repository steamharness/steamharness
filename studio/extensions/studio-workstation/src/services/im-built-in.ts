import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { inboxKey, monitorImInbox, postIm, readImDirectory, readRecentImChats, readOlderChatSummaries, searchImInbox, verifyImSession, type ChatHistoryPage, type ChatSummary, type ImSearchSection, type RecentConversations, type RecentPage, type UnreadSample } from './im-inbox.ts';
import { reconcileImNotifications } from './im-notification-state.ts';
import { imBackoff } from './im-retry.ts';
import { ImBotHost } from './im-bot-host.ts';
import type { FolderBots } from './folder-bots.ts';
import { createLocalImSocial, type LocalImSocial } from './im-local-social.ts';
import { matchesStudioAccountScope } from './studio-platform.ts';
import { IM_PROJECT_ID, imRecord, openStudioImSession, type StudioImSession } from './im-web-app.ts';
import type { InternalLayerHost, ProjectConnection } from './vscode-types.ts';

export const IM_VIEW = 'studio.builtinIm';
declare const __STEAMHARNESS_STUDIO_PACKAGED__: boolean;
export function developmentImDirectory() {
  if (typeof __STEAMHARNESS_STUDIO_PACKAGED__ !== 'undefined' && __STEAMHARNESS_STUDIO_PACKAGED__) return;
  return process.env.STEAMHARNESS_STUDIO_DEV_IM_DIRECTORY;
}
const hostedId = 'builtin-im';
const ownerCommand = 'studio.internalIsNotificationWindow';
const postCommand = 'studio.internalPostDesktopNotification';
const dismissCommand = 'studio.internalDismissDesktopNotification';
const actionCommand = 'studio.internalDesktopNotificationAction';
const acknowledgeCommand = 'studio.internalAcknowledgeDesktopNotification';
const source = { id: 'studio.builtinIm', label: 'IM' };

const reasons = {
  'signed-out': ['请先登录 Studio。', 'Sign in to Studio.'],
  connecting: ['正在连接 IM…', 'Connecting to IM…'],
  'server-not-configured': ['当前 Server 未配置 IM。', 'IM is not configured on the current Server.'],
  'server-unsupported': ['当前 Server 不支持 IM。', 'The current Server does not support IM.'],
  'server-unavailable': ['暂时无法连接当前 Server。', 'The current Server is unreachable.'],
  'service-unavailable': ['暂时无法连接 IM 服务。', 'The IM service is unreachable.'],
  'account-unavailable': ['Studio 登录已失效。', 'Your Studio sign-in has expired.'],
  'invalid-response': ['IM 登录响应无效。', 'Invalid IM sign-in response.'],
  unknown: ['无法连接 IM。', 'Could not connect to IM.'],
} as const;
type Status = keyof typeof reasons;
const previewStorage = 'studio.im.recent.v1';
type ChatPreview = { owner: string; key: string; saved: number; items: RecentPage['items']; conversations: RecentConversations };
type Chats = RecentPage & { cached?: boolean };
type Directory = Awaited<ReturnType<typeof readImDirectory>>;
type Cached<T> = { result: Promise<T>; expires: number };
type HistoryQuery = { q?: string; before?: string; limit?: number };
type ChatHistory = {
  boundary: string;
  expires: number;
  pages: ChatHistoryPage[];
  pending?: Promise<void>;
  controller: AbortController;
};
type ImNotice = { id: string; conversation?: string };
type Scope = { connection: ProjectConnection; abort: AbortController; ready?: Promise<void>; session?: StudioImSession; refresh?: () => void; bots?: ImBotHost; resident?: boolean;
  recent?: Cached<Chats>; preview?: ChatPreview; receivedPage?: boolean; directory?: Cached<Directory>; latestUnreadNotice?: UnreadSample['latestNotice']; unreadChangedAt?: number;
  chats?: UnreadSample['chats'];
  history?: ChatHistory;
  chatAvatars?: Map<string, string | undefined>;
  searches?: Map<ImSearchSection, AbortController>;
  localSocial?: LocalImSocial };
const sameConnection = (a?: ProjectConnection, b?: ProjectConnection) => a?.serverUrl === b?.serverUrl && a?.accessToken === b?.accessToken;
const validConversation = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 256 && !/^(user|action):/.test(id);
const settings = { pin: 'pinned', star: 'is_star', mute: 'mute', read: 'unread_count', hide: 'hidden' } as const;

export function launchpadImTarget(owner: string, conversation: unknown, user: unknown, action: unknown, title: unknown, history?: unknown) {
  const windowTitle = typeof title === 'string' ? title.slice(0, 120) : undefined;
  if (action === 'home') return { id: action, route: '/home', title: 'IM' };
  if (action === 'search-history') {
    const { keyword, scoped } = imRecord(history);
    const params = new URLSearchParams({ history: '1' });
    if (scoped === true && !validConversation(conversation)) return;
    if (validConversation(conversation)) params.set(scoped === true ? 'conversation_id' : 'selected', conversation);
    if (typeof keyword === 'string') params.set('keyword', keyword.trim().slice(0, 100));
    return { id: action, route: '/search?' + params, title: windowTitle };
  }
  if (action === 'add-contact' || action === 'create-group') return { id: action, route: '/' + action, title: windowTitle };
  const peer = typeof user === 'string' && /^[\w.-]{1,100}$/.test(user) ? user : undefined;
  if (!peer && !validConversation(conversation)) return undefined;
  const id = peer ? 'single_' + createHash('md5').update([owner, peer].sort().join(',')).digest('hex') : conversation as string;
  const query = new URLSearchParams(peer ? { user_id: peer } : { conversation_id: id });
  return { id, route: '/chat?' + query, title: windowTitle, titlebarOverlay: true };
}

/** Resolve Web links and restored targets outside the recent page against the current account. */
async function readChatTitle(session: StudioImSession, conversation: string, peer: string | null, signal: AbortSignal, restoring: boolean) {
  const { data } = await (peer ? postIm(session, '/im/users/list', { ids: [peer], limit: 1 }, signal)
    : postIm(session, '/im/conversations/list', { conversation_id: conversation, limit: 1, refreshProfiles: false }, signal));
  const rows = Array.isArray(data) ? data.map(imRecord) : [];
  const row = rows.find(item => peer ? item._id === peer : item.id === conversation);
  if (!row || (restoring && row.hidden)) return undefined;
  const name = peer ? row.nickname : row.group_id ? imRecord(row.group_info).name : imRecord(row.user_info).nickname;
  return typeof name === 'string' && name.trim() ? name.trim().slice(0, 120) : 'IM';
}

async function boundedNotification(call: () => PromiseLike<boolean>, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  const finished = new AbortController();
  return Promise.race([
    Promise.resolve().then(() => signal.aborted ? false : call()).catch(() => false),
    sleep(3000, false, { signal: AbortSignal.any([finished.signal, signal]), ref: false }).catch(() => false),
  ]).finally(() => finished.abort());
}

/** Owns the session for the window; the view is optional and can be disposed independently. */
export function registerBuiltInIm({ context, vscode, output, account, sidebar, projects }: InternalLayerHost, folderBots?: FolderBots) {
  const browser = vscode.env.uiKind === 2;
  if (!account?.connect || !account.getConnection || !account.onDidChange || !sidebar || browser && !process.env.STEAMHARNESS_STUDIO_WEB_REGISTRY) return;
  // The desktop's profile provider wraps a local path in a vscode-userdata URI.
  const storageUri = context.globalStorageUri;
  const storage = (storageUri?.scheme === 'file' || storageUri?.scheme === 'vscode-userdata') && isAbsolute(storageUri.fsPath)
    ? storageUri.fsPath : undefined;
  const commands = vscode.commands;
  const lang = vscode.env.language;
  const zh = lang.toLowerCase().startsWith('zh');
  const local = (messages: readonly [string, string]) => messages[zh ? 0 : 1];
  const devDirectory = developmentImDirectory();
  const directory = devDirectory ?? join(context.extensionUri?.fsPath ?? '', 'dist', 'builtin-im');
  const devManifest = devDirectory ? join(devDirectory, 'steamharness.json') : undefined;
  const assetStatus = () => devDirectory === undefined || (devManifest && existsSync(devManifest)) ? undefined
    : devManifest ? local(['正在准备内置 IM，请稍后重试。', 'The built-in IM is being prepared. Try again shortly.'])
      : local(['内置 IM 构建不可用，请检查 Dev 启动日志。', 'The built-in IM build is unavailable. Check the Dev startup log.']);
  let disposed = false, scope: Scope | undefined;
  let activeNotice: ImNotice | undefined, status: Status = 'connecting';
  let timer: ReturnType<typeof setTimeout> | undefined, restoring: Promise<void> | undefined, lastConnection: ProjectConnection | undefined;
  let lastReported: Status | undefined;
  const sessionBackoff = imBackoff();
  const listeners = new Set<() => void>();
  const launchpadWindow = Promise.resolve(commands.executeCommand<boolean>('studio.internalIsLaunchpad')).catch(() => false);
  const notifyLibrary = () => {
    if (browser) return;
    void launchpadWindow.then(resident => {
      if (resident && !disposed) return commands.executeCommand('studio.internalLibraryProjectCategoryChanged');
      return undefined;
    }).catch(() => undefined);
  };
  const notifyLaunchpad = (reset: boolean) => {
    void launchpadWindow.then(launchpad => {
      if (launchpad && !disposed) {
        // The Web launchpad refreshes its recent list separately from the notification center.
        if (browser && !reset) void Promise.resolve(commands.executeCommand('studio.internalNotificationChanged')).catch(() => undefined);
        return commands.executeCommand('studio.internalLaunchpadInboxChanged', reset);
      }
      return undefined;
    }).catch(() => undefined);
  };
  const changed = () => {
    for (const listener of listeners) listener();
    notifyLaunchpad(true);
    notifyLibrary();
  };
  let loggedStorageFailure = false;
  const current = (candidate: Scope) => {
    if (scope !== candidate || candidate.abort.signal.aborted) return false;
    return sameConnection(account.getConnection!(), candidate.connection);
  };
  const notifySocial = (candidate: Scope) => {
    if (current(candidate)) void Promise.resolve(commands.executeCommand('studio.internalStudioSocialChanged')).catch(() => undefined);
  };
  const refreshInbox = (candidate: Scope) => {
    candidate.recent = undefined;
    candidate.directory = undefined;
    notifyLaunchpad(false);
    candidate.refresh?.();
  };

  function restorePreview(): ChatPreview | undefined {
    const saved = context.globalState?.get<ChatPreview>(previewStorage);
    if (!saved || !matchesStudioAccountScope(account, saved.owner) || !Number.isFinite(saved.saved) || saved.saved > Date.now() || Date.now() - saved.saved > 24 * 60 * 60_000 ||
        !Array.isArray(saved.items) || !saved.items.length || saved.items.length > 30 ||
        !saved.items.every(item => validConversation(item?.id) && typeof item.name === 'string' && typeof item.preview === 'string') ||
        !Array.isArray(saved.conversations) || saved.conversations.length > 30) return;
    return saved;
  }

  function seedChatView(session: StudioImSession, conversations: RecentConversations) {
    const bootstrap = { ...imRecord(session.binding.bootstrap), recentConversations: conversations };
    // Leave headroom for the other fields of the bounded hosted application binding.
    if (JSON.stringify(bootstrap).length < 120_000) session.binding.bootstrap = bootstrap;
  }

  function publishHistory(candidate: Scope, page: RecentPage, first: ChatHistoryPage) {
    // Reuse the recent IM request. Keep additional pages in memory only for the same account
    // and first-page membership, so incoming messages don't cause repeated full-history scans.
    const boundary = JSON.stringify(page.items.map(item => item.id).sort());
    const history = candidate.history;
    if (history && history.boundary === boundary && history.expires > Date.now()) {
      const changed = JSON.stringify(history.pages[0].rows) !== JSON.stringify(first.rows);
      history.pages[0] = first;
      if (changed) notifyLaunchpad(false);
      return;
    }
    history?.controller.abort();
    candidate.history = { boundary, pages: [first], controller: new AbortController(), expires: Date.now() + 90_000 };
    if (history) notifyLaunchpad(false);
  }

  function chatRows(candidate: Scope) {
    const rows = new Map<string, ChatSummary>();
    for (const page of candidate.history?.pages ?? []) {
      for (const row of page.rows) if (!rows.has(row.id)) rows.set(row.id, row);
    }
    // IM owns the counts. A read conversation is still present in the authorized history.
    for (const row of candidate.chats ?? []) rows.set(row.id, row);
    return [...rows.values()].map(row => {
      const avatarUrl = candidate.chatAvatars?.get(row.id);
      return avatarUrl ? { ...row, avatarUrl } : row;
    });
  }

  async function chatPage(candidate: Scope, session: StudioImSession, history: ChatHistory, query: HistoryQuery) {
    const needle = query.q?.trim().toLowerCase();
    const separator = query.before?.indexOf('_') ?? -1;
    const before = separator > 0 ? Date.parse(query.before!.slice(0, separator)) : undefined;
    const id = query.before?.slice(separator + 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 40));
    const signal = AbortSignal.any([candidate.abort.signal, history.controller.signal, AbortSignal.timeout(10_000)]);
    while (current(candidate) && candidate.history === history && !signal.aborted) {
      const { next, ceiling } = history.pages.at(-1)!;
      const rows = chatRows(candidate);
      if (!next || (ceiling !== undefined && rows.filter(row =>
        row.time > ceiling && (before === undefined || row.time < before || (row.time === before && 'chat-' + row.id < id!)) &&
        (!needle || (row.title + ' ' + row.detail).toLowerCase().includes(needle))).length > limit)) return rows;
      // The tray, unread badge and unread-only pages never fetch older conversations.
      history.pending ??= readOlderChatSummaries(session, signal, next).then(page => {
        if (current(candidate) && candidate.history === history) history.pages.push(page);
      }).finally(() => { history.pending = undefined; });
      try { await history.pending; } catch { break; }
    }
    return current(candidate) ? chatRows(candidate) : [];
  }

  function readChats(candidate: Scope, session: StudioImSession): Promise<Chats> {
    if (candidate.recent && performance.now() < candidate.recent.expires) return candidate.recent.result;
    const first = !candidate.receivedPage;
    const early = Promise.withResolvers<Chats>();
    const key = inboxKey(candidate.connection.serverUrl, session.binding.apiBaseUrl, session.userId);
    const result = readRecentImChats(session, AbortSignal.any([candidate.abort.signal, AbortSignal.timeout(10_000)]), local(['会话', 'Chat']), local,
      (page, conversations, history) => {
        if (!current(candidate) || candidate.recent !== request) return;
        publishHistory(candidate, page, history);
        candidate.receivedPage = true;
        candidate.preview = undefined;
        seedChatView(session, conversations);
        if (first) {
          early.resolve(page);
          notifyLaunchpad(false);
        }
        const owner = account?.getAccountScopeKey?.();
        if (owner && context.globalState && (candidate.resident || browser)) {
          const preview: ChatPreview = { owner, key, saved: Date.now(), items: page.items, conversations };
          void Promise.resolve(context.globalState.update(previewStorage, preview)).catch(() => undefined);
        }
      }, !first);
    const request: Cached<Chats> = candidate.recent = { result: first ? Promise.race([early.promise, result]) : result, expires: performance.now() + 15_000 };
    void result.then(page => {
      if (!current(candidate) || candidate.recent !== request) return;
      candidate.chatAvatars = new Map(page.items.map(item => [item.id, item.avatarUrl]));
      request.result = Promise.resolve(page);
      if (first && page.items.some(item => item.avatarUrl)) notifyLaunchpad(false);
    }, () => {
      if (candidate.recent !== request) return;
      candidate.recent = undefined;
      candidate.preview = undefined;
    });
    return request.result;
  }

  function dismiss() {
    const notice = activeNotice;
    activeNotice = undefined;
    if (notice) void Promise.resolve(commands.executeCommand(dismissCommand, notice.id)).catch(() => undefined);
  }
  function clearScope() {
    clearTimeout(timer); timer = undefined;
    const old = scope; scope = undefined;
    old?.abort.abort();
    dismiss();
    if (old?.session) void old.session.dispose();
  }

  async function handleUnread(candidate: Scope, key: string, sample: UnreadSample) {
    if (browser) return;
    const active = () => current(candidate) && sample.at > (candidate.unreadChangedAt ?? 0);
    if (!active()) return;
    if (!Object.keys(sample.unread).length) dismiss();
    if (!storage) return;
    try {
      if (!await boundedNotification(() => commands.executeCommand<boolean>(ownerCommand), candidate.abort.signal) || !active()) return;
      const allow=await Promise.resolve(commands.executeCommand<boolean>('studio.internalAllowChatAlert',account?.getAccountScopeKey?.())).catch(()=>true);
      if(!active())return;
      await reconcileImNotifications({ directory: storage, key, sample, current: active, async deliver(count, changed) {
        if (!active()) return false;
        if (!count) {
          if (changed) dismiss();
          return true;
        }
        dismiss();
        if(allow===false)return true;
        const id = randomUUID();
        const conversation = sample.latestNotice?.conversation;
        const notice = activeNotice = { id, conversation };
        const shown = await boundedNotification(() => commands.executeCommand<boolean>(postCommand, {
          id, source, title: 'SteamHarness IM',
          message: local([`你有 ${count} 条未读 IM 消息。`, `You have ${count} unread IM ${count === 1 ? 'message' : 'messages'}.`]),
          actionLabel: conversation ? local(['查看会话', 'Open conversation']) : local(['查看最近会话', 'View recent chats']),
        }), candidate.abort.signal);
        if (shown && active()) return true;
        if (activeNotice === notice) dismiss();
        return false;
      } });
    } catch {
      if (!loggedStorageFailure && current(candidate)) {
        loggedStorageFailure = true;
        output.appendLine('[IM] notifications are temporarily unavailable');
      }
    }
  }

  function setStatus(next: Status) {
    if (next !== 'connecting' && next !== 'signed-out' && next !== lastReported) {
      lastReported = next;
      output.appendLine(`[IM] ${next}`);
    }
    status = next; changed();
  }

  const schedule = (callback: () => void) => {
    if (disposed || timer) return;
    timer = setTimeout(() => { timer = undefined; if (!disposed) callback(); }, sessionBackoff.next()).unref();
  };

  function bind(connection: ProjectConnection, resetDelay = false) {
    if (disposed) return;
    if (resetDelay || !sameConnection(lastConnection, connection)) sessionBackoff.reset();
    lastConnection = connection;
    clearScope();
    const candidate = scope = { connection, abort: new AbortController(), preview: restorePreview() } as Scope;
    setStatus('connecting');
    candidate.ready = Promise.resolve().then(() => openStudioImSession(connection, candidate.abort.signal)).then(async session => {
      if (!current(candidate)) { void session.dispose(); return; }
      candidate.session = session;
      // A shared QR code must use the IM space, never the window's loopback preview lease.
      session.binding.bootstrap = { ...imRecord(session.binding.bootstrap), publicEntry: new URL('./', session.binding.apiBaseUrl).href };
      const key = inboxKey(connection.serverUrl, session.binding.apiBaseUrl, session.userId);
      if (candidate.preview?.key === key) seedChatView(session, candidate.preview.conversations);
      else candidate.preview = undefined;
      candidate.localSocial = createLocalImSocial(session, candidate.abort.signal);
      const resident = !browser && await launchpadWindow;
      if (!current(candidate)) return;
      candidate.resident = resident;
      if (resident) {
        if (projects && imRecord(session.binding.bootstrap).studioBotDirectory === 1) {
          candidate.bots = new ImBotHost({context,vscode,output,account,projects},connection.serverUrl,session,candidate.abort.signal,notifyLibrary,folderBots);
        }
        if (!assetStatus()) void sidebar!.prepareHostedInLaunchpad(hostedId, candidate.abort.signal).catch(() => undefined);
        void readChats(candidate, session).catch(() => undefined); // Retry a failed prewarm on explicit open.
      }
      const boundAt = performance.now();
      let firstSample = true;
      candidate.refresh = monitorImInbox({
        session, signal: candidate.abort.signal, onUnread: sample => {
          if (!current(candidate) || sample.at <= (candidate.unreadChangedAt ?? 0)) return Promise.resolve();
          if (!firstSample) { candidate.recent = undefined; candidate.directory = undefined; }
          candidate.latestUnreadNotice = sample.latestNotice;
          candidate.chats = sample.chats;
          firstSample = false;
          notifyLaunchpad(false);
          return handleUnread(candidate, key, sample);
        },
        onNotices: () => {
          if (!current(candidate)) return;
          notifySocial(candidate);
        },
        onBotProfileChanged: () => {
          candidate.recent = undefined;
          candidate.directory = undefined;
          notifySocial(candidate);
          notifyLaunchpad(false);
        },
        onHealthy: () => {
          if (performance.now() - boundAt >= 30_000) { sessionBackoff.reset(); lastReported = undefined; }
        },
        onExpired: () => {
          if (!current(candidate)) return;
          clearScope(); setStatus('service-unavailable');
          schedule(sync);
        },
      });
      changed();
    }).catch(error => {
      if (!current(candidate)) return;
      const reason = imRecord(error).reason;
      const failure = typeof reason === 'string' && Object.hasOwn(reasons, reason) ? reason as Status : 'unknown';
      setStatus(failure);
      if (failure === 'account-unavailable') schedule(() => { if (current(candidate)) restore(candidate); });
      else if (failure !== 'server-unsupported' && failure !== 'server-not-configured') schedule(() => { if (current(candidate)) bind(connection); });
    });
  }

  function restore(retry?: Scope) {
    if (disposed || restoring) return restoring;
    let failed = false;
    restoring = Promise.resolve().then(() => account!.connect!()).then(connection => {
      if (connection && retry && current(retry)) bind(connection);
    }).catch(() => { failed = true; }).finally(() => {
      restoring = undefined;
      if (disposed) return;
      if (failed && (!retry || current(retry))) {
        if (!scope || retry) setStatus('server-unavailable');
        schedule(() => { if (!retry || current(retry)) restore(retry); });
      } else {
        sync();
        if (retry && current(retry)) schedule(() => restore(retry));
      }
    });
    return restoring;
  }
  function sync() {
    if (disposed) return;
    const state = account!.getState?.();
    const connection = account!.getConnection!();
    if (state?.status === 'checking') {
      if (scope && (!connection || scope.connection.serverUrl !== state.serverUrl)) {
        clearScope(); setStatus('connecting');
      }
      return;
    }
    if (connection) {
      if (!sameConnection(connection, scope?.connection) && (!timer || !sameConnection(connection, lastConnection))) bind(connection);
      return;
    }
    if (scope || state?.status !== 'error') clearScope();
    if (state?.status === 'error') {
      setStatus('server-unavailable');
      if (!restoring) schedule(restore);
    } else {
      lastConnection = undefined; lastReported = undefined; sessionBackoff.reset();
      setStatus(state?.status === 'expired' ? 'account-unavailable' : 'signed-out');
    }
  }

  if (folderBots && !browser) context.subscriptions.push(folderBots.handleImRemoval(async (folder, remove) => {
    const candidate = scope;
    await candidate?.ready;
    if (scope !== candidate || candidate && !current(candidate)) {
      throw new Error(local(['IM 连接已变化，请重试。', 'The IM connection changed. Try again.']));
    }
    if (candidate?.bots) {
      await candidate.bots.removeFolderBot(folder, remove);
      candidate.directory = undefined;
      notifySocial(candidate);
    } else {
      // With no IM host, there is no local worker. The next connection retires the missing instance.
      await remove();
    }
  }));

  context.subscriptions.push(
    commands.registerCommand('studio.getLibraryProjectCategory', async uris => {
      const candidate = scope;
      await candidate?.ready;
      if (!candidate || !current(candidate)) return;
      if (!candidate.bots) return candidate.session || status === 'server-unsupported' || status === 'server-not-configured' ? null : undefined;
      const projectUris = await candidate.bots.boundProjectUris(uris);
      if (!current(candidate)) return;
      return {
        label: local(['已加入对话的 Bot', 'Linked bots']),
        emptyLabel: local(['没有已加入对话的 Bot 项目。', 'No bot projects linked to chat.']),
        projectUris,
      };
    }),
    commands.registerCommand('studio.listLibraryProjectActions', async project => { const candidate=scope; await candidate?.ready; return candidate && current(candidate) ? candidate.bots?.actions(project) ?? [] : []; }),
    commands.registerCommand('studio.runLibraryProjectAction', async (uri,action) => {
      const candidate = scope;
      const result = candidate && current(candidate) ? await candidate.bots?.run(uri,action) : undefined;
      if (!candidate || !current(candidate)) return;
      if (result && action === 'bind') void Promise.resolve(commands.executeCommand('studio.internalStudioSocialChanged')).catch(() => undefined);
      return result;
    }),
    { dispose() { disposed = true; listeners.clear(); clearScope(); } },
    account.onDidChange(sync),
    sidebar.registerHosted({
      id: hostedId, viewId: IM_VIEW, title: 'IM', projectId: IM_PROJECT_ID, entryId: 'im', hostNotifications: !browser, standalone: !browser,
      directory,
      ...(!browser && { resolveProjectLink: async (link: string) => {
        const candidate = scope;
        if (!candidate || !current(candidate)) return;
        const target = await candidate.bots?.resolveRunLink(link);
        if (current(candidate)) return target;
      } }),
      getState() {
        const unavailable = assetStatus();
        if (unavailable) return { message: unavailable };
        if (scope?.session && current(scope)) return { binding: scope.session.binding };
        const message = local(reasons[status]);
        if (status === 'connecting') return { message };
        const signin = !scope && (status === 'signed-out' || status === 'account-unavailable');
        return { message, action: {
          label: signin ? local(['登录 Studio', 'Sign in to Studio']) : local(['重试', 'Retry']),
          run: () => {
            if (disposed || scope?.session || status === 'connecting') return;
            if (signin && !scope) return commands.executeCommand('studio.openLogin');
            if (scope) bind(scope.connection, true);
            else { clearTimeout(timer); timer = undefined; restore(); }
          },
        } };
      },
      onDidChange(listener) { listeners.add(listener); return { dispose: () => listeners.delete(listener) }; },
    }),
    commands.registerCommand('studio.internalChatNotifications', (expected, raw) => {
      const candidate = scope;
      if (!candidate?.session || !matchesStudioAccountScope(account, expected) || !current(candidate)) return [];
      const history = candidate.history;
      if (raw && history?.pages.at(-1)?.next) {
        const { filter, q, limit, before } = imRecord(raw);
        if ((!filter || filter === 'all') && (q === undefined || typeof q === 'string')
          && (before === undefined || typeof before === 'string') && (limit === undefined || typeof limit === 'number')) {
          return chatPage(candidate, candidate.session, history, { q, limit, before });
        }
      }
      return chatRows(candidate);
    }),
    commands.registerCommand('studio.internalGroupDecision',async(expected,id,accept)=>{
      const candidate=scope;
      if(!candidate?.session || !matchesStudioAccountScope(account,expected) || !current(candidate) ||
        typeof id!=='string' || !/^[a-f0-9]{24}$/.test(id) || typeof accept!=='boolean') return false;
      const reply=await postIm(candidate.session,'/im/groups/respondJoin',{request_id:id,accept},candidate.abort.signal);
      if (!current(candidate)) return false;
      notifySocial(candidate);
      return reply.updated===1;
    }),
    commands.registerCommand('studio.getLaunchpadInbox', async () => {
      const candidate = scope;
      if (candidate?.preview && current(candidate) && status === 'connecting' && !candidate.session) {
        return { connection: 'connecting', cached: true, items: candidate.preview.items };
      }
      if (disposed || !candidate?.session || !current(candidate)) return { items: [], message: local(reasons[status]),
        connection: status === 'signed-out' || status === 'account-unavailable' ? 'guest' : status === 'connecting' ? 'connecting' : 'offline' };
      try {
        const pending = readChats(candidate, candidate.session);
        if (candidate.preview) {
          void pending.catch(() => { if (current(candidate)) notifyLaunchpad(false); });
          return { connection: 'connected', cached: true, items: candidate.preview.items };
        }
        const { items, latestNotice: recentNotice } = await pending;
        if (!current(candidate)) return { items: [] };
        // The unread sample can include newer messages outside the pinned/sorted recent page.
        // For rows on the recent page, use their current read/mute status instead of an older sample.
        const unread = candidate.latestUnreadNotice;
        const notice = unread && !items.some(row => row.id === unread.conversation) && (!recentNotice || unread.time > recentNotice.time)
          ? unread : recentNotice;
        const latestNotice = notice && { ...notice, title: notice.title || 'IM', detail: notice.detail || local(['发来一条消息', 'Sent a message']), source: 'im' as const };
        return { connection: 'connected', items, latestNotice, message: items.length ? undefined : local(['暂无最近会话。', 'No recent chats.']) };
      } catch {
        return { connection: 'offline', items: [], message: current(candidate) ? local(reasons['service-unavailable']) : undefined };
      }
    }),
    commands.registerCommand('studio.searchLaunchpadInbox', async raw => {
      const candidate = scope;
      const { kind, keyword, skip } = imRecord(raw);
      if (!candidate?.session || !current(candidate) || (kind !== 'users' && kind !== 'groups' && kind !== 'history' && kind !== 'favorites') ||
          typeof keyword !== 'string' || !keyword.trim() || keyword.length > 100 || typeof skip !== 'number' || !Number.isSafeInteger(skip) || skip < 0) return;
      const requests = candidate.searches ??= new Map<ImSearchSection, AbortController>();
      requests.get(kind)?.abort();
      const request = new AbortController();
      requests.set(kind, request);
      try {
        const signal = AbortSignal.any([request.signal, candidate.abort.signal, AbortSignal.timeout(15_000)]);
        const result = await searchImInbox(candidate.session, signal, kind, keyword.trim(), skip);
        if (current(candidate) && !signal.aborted) return result;
      } catch {
        // The search surface keeps successful sections and offers an individual retry.
        return undefined;
      } finally {
        if (requests.get(kind) === request) requests.delete(kind);
      }
    }),
    commands.registerCommand('studio.getLaunchpadDirectory', async () => {
      const candidate = scope;
      if (!candidate?.session || !current(candidate)) return;
      if (!candidate.directory || candidate.directory.expires <= performance.now()) {
        const result = readImDirectory(candidate.session, AbortSignal.any([candidate.abort.signal, AbortSignal.timeout(12_000)]), local(['群聊', 'Group']));
        candidate.directory = { result, expires: performance.now() + 30_000 };
        void result.catch(() => { if (candidate.directory?.result === result) candidate.directory = undefined; });
      }
      const result = await candidate.directory.result;
      if (current(candidate)) return result;
    }),
    commands.registerCommand('studio.refreshLaunchpadInbox', () => {
      const candidate = scope;
      if (candidate?.session && current(candidate)) refreshInbox(candidate);
    }),
    commands.registerCommand('studio.changeLaunchpadConversation', async raw => {
      const candidate = scope;
      const { id, setting, value } = imRecord(raw);
      if (!candidate?.session || !current(candidate) || !validConversation(id) || typeof setting !== 'string' ||
          !Object.hasOwn(settings, setting) || typeof value !== 'boolean') throw new Error(local(['会话不可用。', 'The conversation is unavailable.']));
      await postIm(candidate.session, '/im/conversations/update', { conversation_id: id,
        changes: { [settings[setting as keyof typeof settings]]: setting === 'read' ? (value ? 0 : 1) : value },
      }, AbortSignal.any([candidate.abort.signal, AbortSignal.timeout(8000)]));
      if (!current(candidate)) return;
      if (setting === 'hide' || setting === 'mute' || setting === 'read') {
        candidate.unreadChangedAt = Date.now();
        if (value) {
          candidate.chats = candidate.chats?.filter(row => row.id !== id);
          if (setting !== 'read') {
            const history = candidate.history;
            if (history) {
              history.controller.abort();
              const first = history.pages[0];
              candidate.history = { ...history, pending: undefined, controller: new AbortController(),
                pages: [{ ...first, rows: first.rows.filter(row => row.id !== id) }] };
            }
          }
        }
        if (value && candidate.latestUnreadNotice?.conversation === id) candidate.latestUnreadNotice = undefined;
      }
      refreshInbox(candidate);
    }),
    commands.registerCommand('studio.openLaunchpadInbox', async (requestId, conversation, user, action, title, verifyTarget, history, hostHistory) => {
      if (!scope && status === 'connecting') await restore();
      const candidate = scope;
      if (candidate && !candidate.session) await candidate.ready;
      if (disposed || !candidate?.session || !current(candidate) || typeof requestId !== 'string') return local(reasons[status]);
      const target = launchpadImTarget(candidate.session.userId, conversation, user, action, title, history);
      if (!target) return local(['请先选择一个会话。', 'Select a conversation first.']);
      const unavailable = assetStatus();
      if (unavailable) return unavailable;
      // Confirm service and identity without loading another copy of the chat list on every click.
      try {
        const signal = AbortSignal.any([candidate.abort.signal, AbortSignal.timeout(10_000)]);
        const checkTarget = browser || verifyTarget === true;
        if (checkTarget && target.route.startsWith('/chat?')) {
          const peer = new URLSearchParams(target.route.slice('/chat?'.length)).get('user_id');
          const [, name] = await Promise.all([
            verifyImSession(candidate.session, signal),
            readChatTitle(candidate.session, target.id, peer, signal, verifyTarget === true),
          ]);
          if (!name) return local(['当前账号无法打开此会话。', 'This conversation is unavailable to the current account.']);
          target.title = name;
        } else {
          await verifyImSession(candidate.session, signal);
          if (checkTarget && target.id === 'add-contact') target.title = local(['添加朋友', 'Add friend']);
          if (checkTarget && target.id === 'create-group') target.title = local(['发起群聊', 'Start a group chat']);
        }
      } catch (error) {
        if (current(candidate) && imRecord(error).reason === 'account-unavailable') { clearScope(); setStatus('service-unavailable'); schedule(sync); }
        return local(reasons['service-unavailable']);
      }
      if (!current(candidate)) return local(reasons[status]);
      try { await sidebar.showHostedInLaunchpad(hostedId, requestId, candidate.abort.signal, {
        ...target, ...(hostHistory === true && target.route.startsWith('/chat?') && { hostHistory: true }),
      }); return true; }
      catch { return local(['无法加载内置 IM 页面。', 'The built-in IM page could not be loaded.']); }
    }),
    commands.registerCommand(actionCommand, id => {
      const candidate = scope;
      if (disposed || !candidate?.session || !current(candidate) || !activeNotice || id !== activeNotice.id) return false;
      const { conversation } = activeNotice;
      return validConversation(conversation) && candidate.chats?.some(chat => chat.id === conversation)
        ? { conversation } : 'launchpadInbox';
    }),
    commands.registerCommand(acknowledgeCommand, id => !!scope && current(scope) && activeNotice?.id===id),
  );
  if (vscode.window.onDidChangeWindowState) {
    context.subscriptions.push(vscode.window.onDidChangeWindowState(state => { if (state.focused) scope?.refresh?.(); }));
  }
  // Account storage and network access are not prerequisites for extension activation.
  setImmediate(() => {
    if (disposed || scope || restoring) return;
    if (account.getConnection!()) sync();
    else restore();
  }).unref();
  return () => scope && current(scope) ? scope.localSocial : undefined;
}
