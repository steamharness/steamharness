import type { WebAppProvider, WebAppFailureReason, WebAppRequest } from '../web-app-types.ts';
import { createImEnvironmentAccounts } from './im-environment-accounts.ts';
import type { InternalLayerHost, ProjectConnection } from './vscode-types.ts';

export function registerImWebApp({ context, vscode, webApps, account }: Pick<InternalLayerHost, 'context' | 'vscode' | 'webApps' | 'account'>): void {
  if (!webApps) return;
  const authorize = createImEnvironmentAccounts({
    secrets: context.secrets,
    language: vscode.env.language,
    device:account?.loginDevice?.bind(account),
    open: url => vscode.env.openExternal(vscode.Uri.parse(url)),
  });
  context.subscriptions.push(webApps.registerProvider(createImWebAppProvider({ authorize })));
}

function connectionError(reason: WebAppFailureReason): Error {
  return Object.assign(new Error(reason), { reason });
}

export const IM_PROJECT_ID = '0eb4ee58-ca05-40ba-9442-e6cc25afaf71';
export const IM_SERVICE = 'im.steamharness';
export const IM_API_CONFIGURATION = 'STEAMHARNESS_IM_API_BASE_URL';
const legacyDefaultApi = 'http://127.0.0.1:7481/api';
export function imRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function origin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw connectionError('invalid-response'); }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) throw connectionError('invalid-response');
  return url.origin;
}
function apiUrl(value: string): URL {
  let api: URL;
  try { api = new URL(value); } catch { throw connectionError('invalid-response'); }
  origin(api.origin);
  if (!/^(?:\/s\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})?\/api$/.test(api.pathname) || api.search || api.hash || api.username || api.password) throw connectionError('invalid-response');
  return api;
}
export async function imRequest(url: string, init: RequestInit, stage: 'server' | 'service' = 'service'): Promise<Record<string, unknown>> {
  const unavailable = stage === 'server' ? 'server-unavailable' : 'service-unavailable';
  const unauthorized = () => Object.assign(connectionError('account-unavailable'), { stage });
  let response: Response;
  try { response = await fetch(url, init); }
  catch { throw connectionError(unavailable); }
  if (response.status === 401 || response.status === 403) throw unauthorized();
  if (stage === 'server' && response.status === 503) {
    const body = await response.json().catch(() => undefined);
    throw connectionError(imRecord(body).errMessage === 'IM integration is not configured.' ? 'server-not-configured' : 'server-unavailable');
  }
  if (stage === 'server' && response.status === 404) throw connectionError('server-unsupported');
  if (!response.ok) throw connectionError(unavailable);
  let body: Record<string, unknown>;
  try { body = imRecord(await response.json()); }
  catch { throw connectionError('invalid-response'); }
  if (body.errCode === 401 || body.errCode === 403) throw unauthorized();
  if (body.errCode !== 0) throw connectionError(unavailable);
  return body;
}
const sameIssuer = (value: string) => {
  const url = new URL(value); if (url.hostname === 'localhost') url.hostname = '127.0.0.1'; return url.origin;
};

async function exchangeImSession(connection: ProjectConnection, issuer: string, projectId: string, entryId: string, signal: AbortSignal, selectedApi?: URL) {
  const post = (body: unknown, token?: string): RequestInit => ({
    method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body),
  });
  const envelope = await imRequest(issuer + '/api/im/auth/tickets', post({ projectId, entryId }, connection.accessToken), 'server');
  const ticket = imRecord(envelope.data);
  if (typeof ticket.issuer !== 'string' || sameIssuer(origin(ticket.issuer)) !== sameIssuer(issuer) ||
    typeof ticket.code !== 'string' || !/^[\w-]{43}$/.test(ticket.code) || typeof ticket.apiBaseUrl !== 'string') throw connectionError('invalid-response');
  // A project can choose an environment, but only the authenticated issuer
  // can designate the host and service space that may redeem its ticket.
  const authorizedApi = apiUrl(ticket.apiBaseUrl);
  if (selectedApi && (sameIssuer(selectedApi.origin) !== sameIssuer(authorizedApi.origin) ||
    selectedApi.pathname !== authorizedApi.pathname)) throw connectionError('invalid-response');
  const api = authorizedApi;
  signal.throwIfAborted();
  // Once exchange begins, keep the response long enough to revoke a session created during an account switch.
  const session = await imRequest(api.href + '/auth/exchange', { ...post({ code: ticket.code }), signal: AbortSignal.timeout(10_000) });
  const token = imRecord(session.newToken), userId = imRecord(session.userInfo)._id;
  if (typeof token.token !== 'string' || !/^[\w-]{43}$/.test(token.token) || typeof token.tokenExpired !== 'number' ||
      !Number.isFinite(token.tokenExpired) || token.tokenExpired <= Date.now() || typeof userId !== 'string' || !userId) throw connectionError('invalid-response');
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    await fetch(api.href + '/auth/logout', { method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(5000),
      headers: { Authorization: 'Bearer ' + token.token, 'Content-Type': 'application/json' }, body: '{}' }).catch(() => undefined);
  };
  if (signal.aborted) { await dispose(); signal.throwIfAborted(); }
  return {
    binding: { service: IM_SERVICE, apiBaseUrl: api.href, accountUrl: issuer + '/settings/profile', bootstrap: session },
    userId, token: token.token, expiresAt: token.tokenExpired, dispose,
  };
}

/** This trusted built-in never uses configuration overrides or opens an authorization page. */
export function openStudioImSession(connection: ProjectConnection, signal: AbortSignal) {
  return exchangeImSession(connection, origin(connection.serverUrl), IM_PROJECT_ID, 'im', signal).catch(error => {
    // A rejected IM ticket does not mean Studio's sign-in has expired.
    const { reason, stage } = imRecord(error);
    if (reason === 'account-unavailable' && stage === 'service') throw connectionError('service-unavailable');
    throw error;
  });
}
export type StudioImSession = Awaited<ReturnType<typeof openStudioImSession>>;

export function createImWebAppProvider(options: {
  projectId?: string;
  authorize?: (issuer: string, input: WebAppRequest) => Promise<WebAppRequest['connection']>;
} = {}): WebAppProvider {
  const projectId = options.projectId ?? IM_PROJECT_ID;
  if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(projectId)) throw new Error('Invalid IM project ID.');
  return {
    matches: input => input.projectId === projectId && input.entryId === 'im' && input.service === IM_SERVICE,
    async open(input) {
      if (input.projectId !== projectId || input.entryId !== 'im' || input.service !== IM_SERVICE) throw connectionError('account-unavailable');
      const hostIssuer = input.connection?.serverUrl ?? input.serverUrl;
      const configuredApi = input.configuration?.params[IM_API_CONFIGURATION];
      if (configuredApi !== undefined && typeof configuredApi !== 'string') throw connectionError('invalid-response');
      let selectedApi = configuredApi?.trim() ? apiUrl(configuredApi.trim()) : undefined;
      const config = selectedApi ? await imRequest(selectedApi.href + '/auth/config', {
        method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.any([input.signal, AbortSignal.timeout(10_000)]),
        headers: { 'Content-Type': 'application/json' }, body: '{}',
      }, 'service').catch(error => {
        input.signal.throwIfAborted();
        // Older IM releases copied the standalone runner URL into the saved Default profile.
        if (imRecord(error).reason !== 'service-unavailable') throw error;
        if (projectId !== IM_PROJECT_ID || input.configuration?.name !== 'Default' || selectedApi?.href !== legacyDefaultApi || !hostIssuer) {
          throw connectionError('environment-unavailable');
        }
        selectedApi = undefined;
      }) : undefined;
      const issuer = origin(config ? String(config.issuer) : hostIssuer ?? '');
      const useStudio = !!hostIssuer && sameIssuer(origin(hostIssuer)) === sameIssuer(issuer);
      if (input.interactive === false || !input.connection) {
        return { binding: { service: IM_SERVICE, apiBaseUrl: selectedApi?.href ?? issuer + '/api', bootstrap: null,
          login: { kind: useStudio ? 'studio' : 'external', serverUrl: issuer, environment: input.configuration?.name } }, dispose() {} };
      }
      const connection = useStudio ? input.connection : await options.authorize?.(issuer, input);
      if (!connection || sameIssuer(origin(connection.serverUrl)) !== sameIssuer(issuer)) throw connectionError('account-unavailable');
      const { binding, dispose } = await exchangeImSession(connection, issuer, input.projectId, input.entryId, input.signal, selectedApi);
      return { binding, dispose };
    },
  };
}
