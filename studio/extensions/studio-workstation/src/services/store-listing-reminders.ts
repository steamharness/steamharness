import { createHash } from 'node:crypto';
import { storeProjectConsolePath } from '../../../../../shared/service-urls/store-publication.ts';
import { accountRequest, responseData } from './studio-platform.ts';
import type { InternalLayerHost } from './vscode-types.ts';

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
interface ReadyListing {
  entryId: string;
  profileRevisionId: string;
  codeRevisionId: string;
  title: string;
  version: string;
}

export function storeConsoleUrl(origin: string, entryId?: string) {
  const url = new URL(entryId ? storeProjectConsolePath(entryId) : '/store', origin);
  if (url.hostname === '127.0.0.1' && url.port === '7126') url.hostname = 'localhost';
  return url.href;
}

/** Only the focused Studio window notifies. The server owns readiness, including reviews finished while offline. */
export function registerListingReminders({ account, context, vscode }: Pick<InternalLayerHost, 'account' | 'context' | 'vscode'>, refresh: () => void) {
  const state = context.globalState;
  if (!state || !account?.getAccountScopeKey || !vscode.window.state) return;
  const zh = vscode.env.language.startsWith('zh');
  const open = zh ? '去到控制台' : 'Go to Console';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: AbortController | undefined;
  let disposed = false;
  const schedule = (delay = 1_000) => {
    clearTimeout(timer);
    if (!disposed && vscode.window.state?.focused && account.getAccountScopeKey?.() && account.getConnection?.()) {
      timer = setTimeout(() => { void poll(); }, delay);
      timer.unref();
    }
  };
  async function poll() {
    const scope = account?.getAccountScopeKey?.();
    const connection = account?.getConnection?.();
    if (disposed || !connection || !scope || !state || !vscode.window.state?.focused) return;
    const controller = active = new AbortController();
    try {
      const request = accountRequest(account, connection);
      const current = () => !disposed && !controller.signal.aborted && scope === account?.getAccountScopeKey?.()
        && request.origin === new URL(account.getConnection?.()?.serverUrl ?? 'about:blank').origin;
      const response = await request.fetch('/api/store/projects/ready-to-list', {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]),
      });
      const { items } = await responseData<{ items: ReadyListing[] }>(response);
      request.check();
      if (!current() || !vscode.window.state.focused || !Array.isArray(items)) return;
      const key = 'studio.store.reminders.' + createHash('sha256').update(JSON.stringify([request.origin, scope])).digest('hex');
      const seen = new Set(state.get<string[]>(key) ?? []);
      const pending = items.filter(item => item && [item.entryId, item.profileRevisionId, item.codeRevisionId].every(id => typeof id === 'string' && uuid.test(id))
        && typeof item.title === 'string' && typeof item.version === 'string' && /^\d+\.\d+\.\d+$/.test(item.version)
        && !seen.has(`${item.profileRevisionId}:${item.codeRevisionId}`));
      if (!pending.length) return;
      for (const item of pending) seen.add(`${item.profileRevisionId}:${item.codeRevisionId}`);
      const first = pending[0];
      const name = `${first.title.replace(/[\r\n\[\]]/g, ' ').slice(0, 120)} v${first.version}`;
      const message = pending.length === 1
        ? zh ? `steamharness 助手：${name} 的资料和代码均已通过审核，请到控制台点击「确认上架」。` : `steamharness assistant: Both reviews passed for ${name}. Select Confirm listing in the Console.`
        : zh ? `steamharness 助手：${pending.length} 个项目的资料和代码均已通过审核，请到控制台确认上架。` : `steamharness assistant: ${pending.length} projects passed both reviews. Confirm their listings in the Console.`;
      const url = storeConsoleUrl(request.origin, pending.length === 1 ? first.entryId : undefined);
      void Promise.resolve(vscode.window.showInformationMessage(message, open)).then(async action => {
        if (action === open && current()) await vscode.env.openExternal(vscode.Uri.parse(url));
      }).catch(() => undefined);
      refresh();
      await state.update(key, [...seen].slice(-200));
    } catch { /* An offline or older server cannot provide reminders. Retry on the next check. */ }
    finally {
      if (active === controller) { active = undefined; schedule(60_000); }
    }
  }
  const restart = () => { active?.abort(); active = undefined; schedule(); };
  const accountListener = account.onDidChange?.(restart);
  const focusListener = vscode.window.onDidChangeWindowState?.(restart);
  context.subscriptions.push({ dispose() {
    disposed = true;
    accountListener?.dispose(); focusListener?.dispose();
    clearTimeout(timer); active?.abort();
  } });
  schedule();
}
