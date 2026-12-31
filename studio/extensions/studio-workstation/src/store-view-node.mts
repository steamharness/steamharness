import { randomBytes } from 'node:crypto';
import { storeShareUrl } from '../../../../shared/service-urls/store-share.ts';
import { StoreDownloadError, storeId, type createStoreInstaller } from './store-install.mts';
import { StudioHttpError } from './service-request.mts';
import { developmentExtensionSource } from './store-source.mts';

type Disposable = { dispose(): unknown };
type StoreInstaller = Pick<ReturnType<typeof createStoreInstaller>, 'savePackage'> & ((entryId: string, releaseId: string) => Promise<boolean>);
interface StoreView {
  readonly visible: boolean;
  readonly webview: {
    html: string;
    options: { enableScripts?: boolean; localResourceRoots?: readonly unknown[] };
    postMessage(message: unknown): PromiseLike<boolean>;
    onDidReceiveMessage(listener: (message: unknown) => void): Disposable;
  };
  onDidDispose(listener: () => void): Disposable;
  onDidChangeVisibility(listener: () => void): Disposable;
}
interface StoreViewHost {
  context: { subscriptions: Disposable[] };
  vscode: {
    env: { language: string; clipboard?: { writeText(value: string): PromiseLike<void> } };
    commands: { executeCommand(command: string, ...args: unknown[]): PromiseLike<unknown> };
    window: { registerWebviewViewProvider?(id: string, provider: {
      resolveWebviewView(view: StoreView, context: unknown, token: { readonly isCancellationRequested: boolean }): void;
    }, options: { webviewOptions: { retainContextWhenHidden: boolean } }): Disposable };
  };
  account?: {
    getConnection?(): { serverUrl: string; accessToken: string } | undefined;
    getState?(): { status?: string };
    getAccountScopeKey?(): string | undefined;
    onDidChange?(listener: () => void): Disposable;
  };
  install: StoreInstaller;
  getServer(): string;
  storeUrl(server: string, surface: 'web' | 'studio', publish?: boolean): string;
  openExternal(url: string): PromiseLike<boolean>;
}

const viewType = "studio.launchpadStore";
const imageTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
const maxImageBytes = 5 * 1024 * 1024;
const requestTypes = ["store-request", "store-sign-in", "store-install", "store-install-extension", "store-save-package", "store-copy-share-link", "store-open-publisher", "store-open-account"];

// Only allow public catalogue reads. Account actions open the selected Server
// in the browser; neither cookies nor financial writes go through the webview.
function planRead(target: URL) {
  if (target.pathname === '/api/store/ai-plans') {
    return [...target.searchParams.keys()].every(key =>
      ['q', 'kind', 'model', 'page', 'pageSize'].includes(key) && target.searchParams.getAll(key).length === 1);
  }
  return !target.search && /^\/api\/store\/ai-plans\/[1-9]\d{0,9}$/.test(target.pathname);
}

function accountDestination(server: string, data: Record<string, unknown>) {
  const { page, planId, revision } = data;
  const base = new URL(server);
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password) return;
  const positiveId = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
  if (page === 'checkout' && positiveId(planId) && positiveId(revision)) {
    return new URL(`/settings/orders/checkout/${planId}/${revision}`, base).href;
  }
  if (page === 'store-checkout' && typeof data.entryId === 'string' && storeId.test(data.entryId) && positiveId(revision)) {
    return new URL(`/settings/orders/checkout/store/${data.entryId}/${revision}`, base).href;
  }
  if (page === 'purchases' || page === 'income') return new URL('/settings/' + page, base).href;
  if (page === 'owned') return new URL('/settings/ai#ai-owned', base).href;
  if (page === 'orders' || page === 'payments') return new URL('/settings/' + page, base).href;
}

/** The Store page uses this transport to browse and install releases from its selected Server. */
export function registerStoreView({ context, vscode, account, install, getServer, storeUrl, openExternal }: StoreViewHost) {
  const registration = vscode.window.registerWebviewViewProvider?.(viewType, {
    resolveWebviewView: (view, _context, token) => {
      if (!token.isCancellationRequested) mount(view);
    },
  }, { webviewOptions: { retainContextWhenHidden: true } });
  if (registration) context.subscriptions.push(registration);

  function mount(view: StoreView) {
    const webview = view.webview;
    webview.options = { enableScripts: true, localResourceRoots: [] };
    const lifetime = new AbortController();
    let server = getServer();
    let connection = account?.getConnection?.();
    let status = account?.getState?.().status;
    let scope = account?.getAccountScopeKey?.();
    let sessionRevision = 0;
    let frameRevision = 0;
    let signingIn = false;
    const url = (surface: "web" | "studio", publish = false) => storeUrl(server, surface, publish);
    const render = () => {
      webview.html = storeWebviewHtml(url("studio"), vscode.env.language);
    };
    const syncSession = () => {
      const nextServer = getServer();
      const nextConnection = account?.getConnection?.();
      const nextStatus = account?.getState?.().status;
      const nextScope = account?.getAccountScopeKey?.();
      const serverChanged = nextServer !== server;
      const changed = serverChanged || nextStatus !== status || nextScope !== scope || nextConnection?.accessToken !== connection?.accessToken;
      server = nextServer; connection = nextConnection; status = nextStatus; scope = nextScope;
      if (!changed) return;
      ++sessionRevision;
      if (serverChanged) { ++frameRevision; render(); }
      else void webview.postMessage({ type: "store-session-changed" });
    };
    const subscription = account?.onDidChange?.(syncSession);
    const messages = webview.onDidReceiveMessage(async message => {
      if (!message || typeof message !== "object") return;
      const data = message as Record<string, unknown>;
      const frame = frameRevision;
      const session = sessionRevision;
      if (data.type === "store-sign-in") {
        if (!view.visible || signingIn) return;
        signingIn = true;
        try { await vscode.commands.executeCommand("studio.launchpadSignIn"); }
        catch { void webview.postMessage({ type: "store-session-changed" }); }
        finally { signingIn = false; }
        return;
      }
      if (data.type === "store-open-publisher") {
        if (view.visible) void Promise.resolve(openExternal(url("web", true))).catch(() => undefined);
        return;
      }
      const id = data.requestId;
      if (typeof id !== "string" || !storeId.test(id)) return;
      const post = (response: object) => {
        if (!lifetime.signal.aborted && frame === frameRevision) void webview.postMessage({ type: "store-response", requestId: id, ...response });
      };
      try {
        if (data.type === 'store-open-account') {
          const destination = accountDestination(server, data);
          if (!view.visible || !destination) throw new StudioHttpError(403);
          post(json(200, { opened: await openExternal(destination) }));
          return;
        }
        if (data.type === "store-copy-share-link") {
          if (!view.visible || !vscode.env.clipboard) throw new StudioHttpError(403);
          if (typeof data.entryId !== "string" || !storeId.test(data.entryId) || typeof data.version !== "string" || !/^\d+\.\d+\.\d+$/.test(data.version)) throw new StudioHttpError(400);
          await vscode.env.clipboard.writeText(storeShareUrl(url("web"), data.entryId, data.version));
          post(json(200, { copied: true }));
          return;
        }
        if (data.type === 'store-install-extension') {
          if (!view.visible || typeof data.entryId !== 'string' || !storeId.test(data.entryId)
            || typeof data.releaseId !== 'string' || !storeId.test(data.releaseId)) throw new StudioHttpError(400);
          const installed = await vscode.commands.executeCommand('studio.internalStoreExtension', {
            action: 'install', entryId: data.entryId, releaseId: data.releaseId,
          });
          post(json(200, { installed: installed === true })); return;
        }
        if (data.type === "store-install" || data.type === "store-save-package") {
          const save = data.type === "store-save-package";
          if (!view.visible) { post(json(200, save ? { saved: false } : { installed: false })); return; }
          if (typeof data.entryId !== "string" || !storeId.test(data.entryId) ||
              typeof data.releaseId !== "string" || !storeId.test(data.releaseId)) throw new StudioHttpError(400);
          const result = save ? await install.savePackage(data.entryId, data.releaseId) : await install(data.entryId, data.releaseId);
          post(json(200, save ? { saved: result } : { installed: result }));
          return;
        }
        if (data.type !== "store-request" || data.method !== "GET" || typeof data.path !== "string" || data.path.length > 2048) throw new StudioHttpError(403);
        if (data.path === "/api/auth/session") {
          if (status === "checking" || status === "error") throw new StudioHttpError(503);
          post(json(200, { authenticated: !!connection }));
          return;
        }
        const target = new URL(data.path, server);
        const isCatalog = target.pathname === "/api/store/entries" || target.pathname === '/api/store/extensions';
        const [prefix, entry, suffix] = target.pathname.slice("/api/store/".length).split("/");
        const technical = prefix === "entries" && suffix === "technical";
        const extensionAccess = prefix === 'extensions' && suffix === 'access';
        const accountRead = technical || extensionAccess;
        const isEntry = prefix === "entries" && (suffix === undefined || technical);
        const extension = prefix === 'extensions' && suffix === undefined && [...target.searchParams.keys()].every(key => key === 'page');
        const isImage = prefix === "media" && suffix === undefined;
        const expectedPath = `/api/store/${prefix}/${entry}${technical ? "/technical" : extensionAccess ? "/access" : ""}`;
        if (target.origin !== server || target.hash || target.username || target.password || !data.path.startsWith("/api/store/")
          || target.pathname + target.search !== data.path
          || (!isCatalog && !planRead(target) && (!storeId.test(entry ?? "") || target.pathname !== expectedPath || (!extension && (target.search || !(isEntry || isImage || extensionAccess)))))) {
          throw new StudioHttpError(403);
        }
        if (accountRead && (!connection || new URL(connection.serverUrl).origin !== server)) throw new StudioHttpError(401);
        const source = prefix === 'extensions' && !extensionAccess ? developmentExtensionSource(server) : undefined;
        const endpoint = source ? new URL(target.pathname + target.search, source.server) : target;
        const response = await fetch(endpoint, {
          credentials: "omit", redirect: "error",
          headers: accountRead ? { Authorization: `Bearer ${connection!.accessToken}` } : undefined,
          signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]),
        });
        const mime = response.headers.get("content-type")?.split(";")[0] ?? "";
        const retryAfter = response.headers.get("retry-after");
        if (accountRead && session !== sessionRevision) { await response.body?.cancel(); throw new StudioHttpError(401); }
        if (!response.ok) {
          await response.body?.cancel();
          post(json(response.status, undefined, retryAfter));
        } else if (isImage) {
          if (!response.body || !imageTypes.has(mime) || Number(response.headers.get("content-length")) > maxImageBytes) {
            await response.body?.cancel(); throw new StudioHttpError(404);
          }
          const chunks: Uint8Array[] = [];
          let size = 0;
          const reader = response.body.getReader();
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              size += value.byteLength;
              if (size > maxImageBytes) throw new StudioHttpError(404);
              chunks.push(value);
            }
          } finally {
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
          }
          post({ status: 200, headers: { "content-type": mime }, encoding: "base64", body: Buffer.concat(chunks, size).toString("base64") });
        } else {
          const body = await response.text();
          if (accountRead && session !== sessionRevision) throw new StudioHttpError(401);
          post({ status: response.status, headers: { "content-type": "application/json" }, body });
        }
      } catch (error) {
        post(error instanceof StoreDownloadError ? json(error.status, undefined, undefined, error.code)
          : json(error instanceof StudioHttpError ? error.status : 503));
      }
    });
    view.onDidDispose(() => {
      lifetime.abort();
      subscription?.dispose();
      messages.dispose();
    });
    view.onDidChangeVisibility(() => { if (view.visible) syncSession(); });
    render();
  }
}

function json(status: number, data?: unknown, retryAfter?: string | null, errorCode?: string) {
  const code = errorCode ?? ({ 400: "invalidInput", 401: "loginRequired", 403: "forbidden", 404: "notFound" } as Record<number, string>)[status] ?? "unavailable";
  return { status, headers: { "content-type": "application/json", ...(retryAfter ? { "retry-after": retryAfter } : {}) },
    body: JSON.stringify(status === 200 ? { errCode: 0, data } : { errCode: status, data: { code } }) };
}

export function storeWebviewHtml(rawUrl: string, language: string) {
  const url = new URL(rawUrl);
  const locale = language.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
  const nonce = randomBytes(16).toString("base64url");
  url.searchParams.set("lang", locale);
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${url.origin}; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
    <style>
      html, body { width: 100%; height: 100%; margin: 0; padding: 0; overflow: hidden; }
      body { background: transparent; }
      #store { display: block; width: 100%; height: 100%; border: 0; }
    </style>
    </head><body><iframe id="store" name="steamharness-store" title="${locale === "zh-CN" ? "SteamHarness 商店" : "SteamHarness Store"}"
      src="${escape(url.href)}" sandbox="allow-scripts allow-same-origin allow-forms"></iframe>
    <script nonce="${nonce}">
      const api = acquireVsCodeApi();
      const frame = document.getElementById('store');
      const origin = ${JSON.stringify(url.origin)};
      const appearance = () => frame.contentWindow?.postMessage({type: 'store-appearance', shareClipboard: true, accountLinks: true, theme: document.body.classList.contains('vscode-light') || document.body.classList.contains('vscode-high-contrast-light') ? 'light' : 'dark'}, origin);
      new MutationObserver(appearance).observe(document.body, {attributes: true, attributeFilter: ['class']});
      window.addEventListener('message', event => {
        const data = event.data;
        if (event.source === frame.contentWindow) {
          if (event.origin !== origin) return;
          if (data?.type === 'store-ready') { appearance(); api.postMessage({type: 'store-ready'}); }
          else if (data?.type === 'store-navigation' && ['catalog', 'project', 'extension'].includes(data.page)) {
            api.postMessage({type: 'store-navigation', page: data.page});
          }
          else if (${JSON.stringify(requestTypes)}.includes(data?.type)) api.postMessage(data);
        } else if (data?.type === 'store-navigation-ready' || data?.type === 'store-back') {
          frame.contentWindow?.postMessage({type: data.type}, origin);
        } else if (['store-response', 'store-session-changed'].includes(data?.type)) {
          frame.contentWindow?.postMessage(data, origin);
        }
      });
    </script></body></html>`;
}

function escape(value: string) {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
