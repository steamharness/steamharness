import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { setTimeout as delay } from 'node:timers/promises';
import {
  allowsAlert,
  isCategory,
  type Notice,
  type Summary,
  type Preferences,
  type Page,
  type NotificationAction,
  type NotificationQuery,
} from '../../../../shared/notifications/index';
import { accountRequest, responseData } from './service-request.mts';
import { RunNoticePresenter } from './notification-run-presenter';
import { LocalNotifications, type LocalKind } from './notification-store';
import {
  conversations,
  DesktopAlertGate,
  independentAlert,
  mergePage,
  refreshOnline,
  snapshot,
  type Heads,
  type ChatCount,
} from './notification-hub';
import type { AccountController } from './workflow-auth';
import type { SettingsState } from './settings-types';

const empty = (): Summary => ({ version: 0, unread: 0, counts: {} });
const root = '/api/notifications';
const signalCommand = 'studio.internalNotificationChanged';
const simpleId = /^[\w.-]{1,180}$/;
interface Request {
  kind: 'summary' | 'page' | 'change' | 'open' | 'runHistory' | 'respond' | 'transfer' | 'update' | 'settings' | 'studio';
  destination?: string;
  query?: NotificationQuery;
  action?: NotificationAction['action'];
  ids?: string[];
  heads?: Heads;
  accept?: boolean;
  id?: string;
  title?: string;
  version?: string;
  stage?: string;
  operation?: string;
  uri?: string;
}

export function registerNotifications(context: vscode.ExtensionContext, account: AccountController) {
  const zh = vscode.env.language.toLowerCase().startsWith('zh');
  let lifetime = new AbortController(),
    scope = '',
    token: string | undefined;
  let server = empty(),
    unread: Notice[] = [],
    offline = false,
    lastRead = 0,
    preferences: Preferences | undefined;
  let reading: Promise<void> | undefined,
    streaming = false;
  let dirty = 0;
  let localStore: LocalNotifications | undefined;
  let presenter: RunNoticePresenter | undefined;
  const browser = vscode.env.uiKind === vscode.UIKind.Web;
  const live = new Set<string>();
  const alertGate = new DesktopAlertGate();
  const retired = context.globalState?.keys?.().filter((key) => key.startsWith('studio.store.reminders.')) ?? [];
  for (const key of retired) void context.globalState.update(key, undefined).then(undefined, () => undefined);
  if (context.globalStorageUri?.fsPath) {
    void rm(join(context.globalStorageUri.fsPath, 'im-notifications.sqlite'), { force: true }).catch(() => undefined);
  }
  const invalidate = (version?: number) => {
    lastRead = 0;
    dirty++;
    void vscode.commands.executeCommand(signalCommand, scope, version).then(undefined, () => undefined);
  };
  function dismiss(id: string) {
    live.delete(id);
    void vscode.commands.executeCommand('studio.internalDismissDesktopNotification', id).then(undefined, () => undefined);
  }
  function reset() {
    lifetime.abort();
    presenter = undefined;
    localStore = undefined;
    lifetime = new AbortController();
    lastRead = 0;
    server = empty();
    unread = [];
    preferences = undefined;
    reading = undefined;
    offline = false;
    streaming = false;
    for (const id of live) dismiss(id);
    alertGate.reset();
  }
  function select() {
    const next = account.workspace()?.owner ?? account.getAccountScopeKey() ?? 'local';
    const nextToken = account.getConnection()?.accessToken;
    if (next !== scope || nextToken !== token) {
      reset();
      scope = next;
      token = nextToken;
    }
    return scope;
  }
  function connect(signal: AbortSignal) {
    const auth = accountRequest(account);
    return async <T>(path: string, body?: object) => {
      signal.throwIfAborted();
      const value = await responseData<T>(
        await auth.fetch(root + path, {
          method: body ? 'POST' : 'GET',
          headers: {
            'X-SteamHarness-Locale': zh ? 'zh-CN' : 'en',
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        }),
      );
      signal.throwIfAborted();
      auth.check();
      return value;
    };
  }
  async function stream(signal: AbortSignal) {
    if (streaming) return;
    streaming = true;
    let wait = 1000;
    while (!signal.aborted) {
      try {
        const auth = accountRequest(account);
        const response = await auth.fetch(root + '/stream', {
          signal: AbortSignal.any([signal, AbortSignal.timeout(340_000)]),
        });
        if (!response.body) throw new Error();
        wait = 1000;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        try {
          while (!signal.aborted) {
            const value = await reader.read();
            if (value.done) break;
            signal.throwIfAborted();
            auth.check();
            buffer += decoder.decode(value.value, { stream: true });
            if (buffer.length > 8192) break;
            const lines = buffer.split('\n');
            buffer = lines.pop()!;
            for (const line of lines) {
              if (!line.startsWith('data:')) continue;
              const version = Number(line.slice(5));
              if (Number.isSafeInteger(version) && version > server.version) invalidate(version);
            }
          }
        } finally {
          await reader.cancel().catch(() => undefined);
        }
      } catch {
        /* reconnect below, HTTP polling reconciles changes if streaming is unavailable */
      }
      if (signal.aborted) return;
      await delay(wait, undefined, { signal, ref: false }).catch(() => undefined);
      wait = Math.min(wait * 2, 30_000);
    }
  }
  const chatRows = async (query?: NotificationQuery) => {
    if (!account.getAccountScopeKey()) return [];
    const rows = await vscode.commands
      .executeCommand<ChatCount[]>('studio.internalChatNotifications', account.getAccountScopeKey(), query)
      .then(
        (r) => r,
        () => undefined,
      );
    return conversations(Array.isArray(rows) ? rows : []);
  };
  async function alert(rows: Notice[], signal: AbortSignal) {
    const delivered: string[] = [];
    if (browser || !rows.length || signal.aborted) return delivered;
    const visible = rows.filter(
      (n) => n.level !== 'info' && (!preferences || allowsAlert(n, preferences, 'desktop', Date.now())),
    );
    for (const group of alertGate.groups(
      visible.filter((n) => !live.has(n.id)),
      Date.now(),
    )) {
      if (signal.aborted) break;
      if (await post(group, signal)) delivered.push(...group.map((row) => row.id));
      else if (!signal.aborted && !independentAlert(group[0])) alertGate.retry(group[0].category);
    }
    return delivered;
  }
  async function post(visible: Notice[], signal: AbortSignal) {
    const first = visible[0];
    const id = first.id;
    if (live.has(id)) return;
    live.add(id);
    const message =
      visible.length > 1
        ? zh
          ? `还有 ${visible.length - 1} 条新通知`
          : `${visible.length - 1} more notifications`
        : first.detail || first.title;
    const shown = await vscode.commands
      .executeCommand<boolean>('studio.internalPostDesktopNotification', {
        id,
        independent: independentAlert(first),
        source: { id: 'studio.inbox.' + first.category, label: 'SteamHarness' },
        title: first.title.replace(/[\r\n]+/g, ' ').slice(0, 120),
        message: message.replace(/[\r\n]+/g, ' ').slice(0, 300),
        actionLabel: zh ? '查看通知' : 'View notification',
      })
      .then(Boolean, () => false);
    if (!shown || signal.aborted) live.delete(id);
    if (live.size > 128) dismiss(live.values().next().value!);
    return shown && !signal.aborted;
  }
  async function sync(signal: AbortSignal) {
    if (!account.getAccountScopeKey()) return;
    void stream(signal);
    if (reading) return reading;
    if (Date.now() - lastRead < (offline || !preferences ? 5000 : 45_000)) return;
    const revision = dirty;
    const api = connect(signal);
    reading = (async () => {
      try {
        // A preferences outage must not hide the inbox, nor opt a user back in to desktop alerts.
        const [state, prefs] = await Promise.all([
          api<Summary>('/summary'),
          api<Preferences>('/preferences').catch(() => undefined),
        ]);
        signal.throwIfAborted();
        const feed = await refreshOnline(api, server, unread, state);
        signal.throwIfAborted();
        if (!Array.isArray(feed) || !state.counts) throw new Error();
        server = state;
        unread = feed;
        preferences = prefs ?? preferences;
        offline = false;
        const ids = unread.map((n) => n.id);
        if (ids.length) {
          const active = vscode.window.state.focused;
          const background = !browser && vscode.workspace.getConfiguration('studio').get('notifications.desktop', true);
          const settings = preferences;
          const alerts = settings ? unread.filter((n) => n.level !== 'info' && allowsAlert(n, settings, 'desktop', Date.now())) : [];
          const claim = async (selected: string[], reserve = false) => {
            // The visible badge covers the full snapshot, even if the unread preview stops at 40.
            // A hidden tray may only reserve the messages it can actually display.
            const result = await api<{ claimed: string[]; reservation?: string }>('/receipt', {
              ids: selected, active: true, ...(reserve ? { reserve: true } : { through: state.version }),
            });
            if (signal.aborted) return;
            const delivered = await alert(alerts.filter((n) => result.claimed.includes(n.id)), signal);
            // A resident host can lose ownership or shut down during posting. Only a
            // confirmed post should suppress Web Push when there is no focused window.
            if (result.reservation && delivered.length && !signal.aborted)
              await api('/receipt', { ids: delivered, active: true, reservation: result.reservation });
          };
          if (active) await claim(ids);
          else {
            await api('/receipt', { ids, active: false });
            // A visible Console/Studio window gets first refusal before a resident tray alerts.
            if (background && alerts.length)
              void delay(1800, undefined, { signal, ref: false })
                .then(async () => {
                  signal.throwIfAborted();
                  if (!vscode.window.state.focused) {
                    if (!vscode.workspace.getConfiguration('studio').get('notifications.desktop', true)) return;
                    const status = await vscode.commands.executeCommand<SettingsState['desktopNotificationStatus']>(
                      'studio.internalGetDesktopNotificationStatus',
                    );
                    // A hidden workbench cannot show an in-app alert. Keep the browser fallback
                    // when macOS has no grant or the desktop session cannot display notifications.
                    if (
                      !status ||
                      !(
                        status.permission === 'granted' ||
                        (status.permission === 'unknown' && status.platform !== 'macos')
                      )
                    )
                      return;
                  }
                  signal.throwIfAborted();
                  await claim(alerts.map((n) => n.id), !vscode.window.state.focused);
                })
                .catch(() => undefined);
          }
        }
        for (const id of live) if (!id.startsWith('local-') && !ids.includes(id)) dismiss(id);
      } catch {
        if (!signal.aborted) offline = true;
      } finally {
        if (!signal.aborted) {
          reading = undefined;
          lastRead = dirty === revision ? Date.now() : 0;
          if (!lastRead) invalidate();
        }
      }
    })();
    return reading;
  }
  context.subscriptions.push(
    vscode.commands.registerCommand('studio.internalAllowChatAlert', async (owner: string) => {
      if (owner !== select()) return false;
      if (!preferences && account.getAccountScopeKey()) {
        const signal = lifetime.signal;
        const next = await connect(signal)<Preferences>('/preferences').catch(() => undefined);
        if (signal.aborted) return false;
        preferences = next;
      }
      return (
        !preferences || allowsAlert({ level: 'info', category: 'collaboration' }, preferences, 'desktop', Date.now())
      );
    }),
    account.onDidChange(() => {
      select();
      invalidate();
    }),
    { dispose: reset },
    vscode.commands.registerCommand('studio.internalNotifications', async (owner: string, request: Request) => {
      await account.waitForWorkspaceAccount();
      if (!request || owner !== select()) throw new Error('Notification account changed');
      const signal = lifetime.signal;
      const workspace = account.workspace();
      const local = workspace && (localStore ??= new LocalNotifications(workspace.runs, zh));
      const display = workspace && (presenter ??= new RunNoticePresenter(
        join(context.extensionUri?.fsPath ?? '', 'dist', 'project-usage-worker.cjs'), workspace.runs, vscode.env.language, signal,
        () => workspace.readHistory().recent));
      const signed = !!account.getAccountScopeKey();
      const api = signed ? connect(signal) : undefined;
      const query = request.query ?? {};
      if (query.category && !isCategory(query.category)) throw new Error('Invalid notification category');
      const id = request.id ?? '';
      switch (request.kind) {
        case 'summary': {
          const [chats] = await Promise.all([chatRows(), sync(signal)]);
          signal.throwIfAborted();
          const { summary: saved, items: previews } = local?.preview() ?? { summary: empty(), items: [] };
          const claimed = !browser && local ? local.claim() : [];
          await display?.present([...(saved.latest ? [saved.latest] : []), ...previews, ...claimed]);
          signal.throwIfAborted();
          if (local && !browser) {
            // Another window may have acknowledged an item while its history was being read.
            const ids = [...live].filter((id) => id.startsWith('local-'));
            if (ids.length || claimed.length) {
              const active = local.unreadIds([...ids, ...claimed.map(row => row.id)]);
              for (const id of ids) if (!active.has(id)) dismiss(id);
              await alert(claimed.filter(row => active.has(row.id)), signal);
            }
          }
          signal.throwIfAborted();
          return snapshot(server, saved, chats, [...unread, ...previews], offline);
        }
        case 'page': {
          signal.throwIfAborted();
          let unavailable = false;
          const result = await mergePage(
            { ...query, limit: 40 },
            chatRows,
            async (q) => {
              const page = local?.page(q);
              if (page) await display?.present(page.items);
              return page;
            },
            async (q) => {
              if (!api) return;
              const params = new URLSearchParams();
              for (const key of ['filter', 'category', 'before', 'q', 'limit'] as const)
                if (q[key]) params.set(key, String(q[key]));
              try {
                return await api<Page>('?' + params);
              } catch {
                unavailable = true;
                return;
              }
            },
          );
          signal.throwIfAborted();
          return { ...result, offline: unavailable };
        }
        case 'change': {
          const { ids, heads, action } = request;
          if (!action || !['read', 'archive', 'restore'].includes(action) || (!ids?.length && !heads))
            throw new Error('Invalid notification action');
          if (ids && (!Array.isArray(ids) || ids.some((i) => !simpleId.test(i)))) throw new Error('Invalid selection');
          const localIds = ids?.filter((i) => i.startsWith('local-'));
          const hostedIds = ids?.filter((i) => !i.startsWith('local-'));
          const filter = { action, category: query.category };
          if (local && (!query.origin || query.origin === 'local') && (!ids || localIds?.length))
            local.change({ ...filter, ids: localIds, through: ids && action !== 'read' ? undefined : heads?.local });
          try {
            if (api && (!query.origin || query.origin === 'online') && (!ids || hostedIds?.length))
              await api('/' + action, {
                category: query.category,
                ids: hostedIds,
                through: ids ? undefined : heads?.online,
              });
          } finally {
            if (!signal.aborted) invalidate();
          }
          return true;
        }
        case 'open':
          if (id.startsWith('chat-')) {
            const chats = await chatRows();
            signal.throwIfAborted();
            return chats.find(item => item.id === id);
          }
          if (!simpleId.test(id)) return;
          if (id.startsWith('local-')) {
            const item = local?.get(id);
            if (item) await display?.present([item]);
            signal.throwIfAborted();
            return item;
          }
          return api?.<Notice>('/' + encodeURIComponent(id));
        case 'runHistory': {
          const history = local?.history(id, query.before) ?? { items: [] };
          await display?.present(history.items);
          signal.throwIfAborted();
          return history;
        }
        case 'respond': {
          if (!simpleId.test(id) || !api || typeof request.accept !== 'boolean') return false;
          const n = await api<Notice>('/' + id);
          if (n.task !== 'open') return false;
          if (n.target?.type === 'friend') await api('/' + id + '/respond', { accept: request.accept });
          else if (n.target?.type === 'join') {
            if (
              !(await vscode.commands.executeCommand(
                'studio.internalGroupDecision',
                owner,
                n.target.id,
                request.accept,
              ))
            )
              return false;
          } else return false;
          signal.throwIfAborted();
          invalidate();
          return true;
        }
        case 'studio': {
          const { destination } = request;
          if (!signed || owner !== account.getAccountScopeKey() || !account.getAiConnection()) return false;
          if (destination !== 'account' && destination !== 'models' && destination !== 'overview' &&
              destination !== 'plans' && destination !== 'orders') return false;
          await account.openNotificationSettings(destination);
          if (signal.aborted) return false;
          // Match Console action reports without making the opened settings wait for the network.
          if (id && simpleId.test(id)) {
            void api?.('/receipt', { ids: [id], active: true, acted: true }).catch(() => undefined);
          }
          return true;
        }
        case 'settings': {
          const connection = account.getConnection();
          if (!connection) return vscode.commands.executeCommand('studio.openLogin');
          const url = new URL('/notifications/' + (id && simpleId.test(id) ? id : 'settings'), connection.serverUrl);
          if (url.hostname === '127.0.0.1') url.hostname = 'localhost';
          return vscode.env.openExternal(vscode.Uri.parse(url.href));
        }
        case 'transfer':
        case 'update': {
          if (!local || !id || id.length > 512 || typeof request.title !== 'string') return;
          const { stage, operation } = request;
          const kind: LocalKind | undefined =
            request.kind === 'update'
              ? 'update'
              : stage === 'failed'
                ? 'transferFailed'
                : stage === 'cancelled'
                  ? 'cancelled'
                  : stage === 'complete'
                    ? operation === 'install'
                      ? 'install'
                      : operation === 'update'
                        ? 'installed'
                        : 'download'
                    : undefined;
          if (!kind) return;
          const key = JSON.stringify([kind, id, request.version]);
          if (
            local.add({
              kind,
              key,
              group: request.kind === 'update' ? 'available' : (operation ?? 'transfer'),
              detail: [request.title, request.version].filter(Boolean).join(' · '),
              uri: request.uri,
              target: { type: request.kind === 'update' ? 'update' : 'download', id },
            })
          )
            invalidate();
          return true;
        }
      }
    }),
  );
}
