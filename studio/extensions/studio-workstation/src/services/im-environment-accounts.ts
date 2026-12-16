import { createHash } from 'node:crypto';
import { ServerAuthClient, type DeviceIdentity } from '../../../../../shared/server-auth/index.ts';
import type { WebAppRequest } from '../web-app-types.ts';
import type { VscodeSecretStore } from './vscode-types.ts';

/** Environment accounts remain in the host secret store, scoped to the Studio sign-in. */
export function createImEnvironmentAccounts(options: {
  secrets: VscodeSecretStore;
  open(url: string): PromiseLike<boolean>;
  language: string;
  device?: (issuer:string)=>Promise<DeviceIdentity>;
  fetcher?: typeof fetch;
}) {
  const fetcher = options.fetcher ?? fetch;
  return async (issuer: string, input: WebAppRequest): Promise<NonNullable<WebAppRequest['connection']>> => {
    if (input.interactive === false || !input.connection) throw Object.assign(new Error('account-unavailable'), { reason: 'account-unavailable' });
    const scope = JSON.stringify([input.projectId, input.entryId, input.connection.serverUrl, input.connection.accessToken, input.configuration?.params, issuer]);
    const key = 'studio.im.account.' + createHash('sha256').update(scope).digest('hex');
    input.signal.throwIfAborted();
    const stored = await options.secrets.get(key);
    if (stored) {
      let saved: { serverUrl?: string; accessToken?: string; expiresAt?: string } = {};
      try { saved = JSON.parse(stored); } catch { /* Invalid or retired secrets require a fresh sign-in. */ }
      if (saved.serverUrl === issuer && typeof saved.accessToken === 'string' && saved.accessToken && (!saved.expiresAt || Date.parse(saved.expiresAt) > Date.now())) {
        let response: Response;
        try {
          response = await fetcher(issuer + '/api/auth/me', { redirect: 'error', credentials: 'omit', signal: AbortSignal.any([input.signal, AbortSignal.timeout(10_000)]), headers: { Authorization: 'Bearer ' + saved.accessToken } });
        } catch { input.signal.throwIfAborted(); throw Object.assign(new Error('server-unavailable'), { reason: 'server-unavailable' }); }
        if (response.ok) {
          const body = await response.json().catch(() => undefined) as { errCode?: number; data?: { profile?: { userId?: string } } } | undefined;
          if (body?.errCode === 0 && body.data?.profile?.userId) return { serverUrl: issuer, accessToken: saved.accessToken };
          if (body?.errCode !== 401 && body?.errCode !== 403) throw Object.assign(new Error('invalid-response'), { reason: 'invalid-response' });
        } else if (response.status !== 401 && response.status !== 403) throw Object.assign(new Error('server-unavailable'), { reason: 'server-unavailable' });
      }
      await options.secrets.delete(key);
    }
    input.signal.throwIfAborted();
    const client = new ServerAuthClient(issuer, fetcher, options.language);
    const started = await client.start({ clientName: 'SteamHarness IM · ' + (input.configuration?.name ?? 'IM'), source: 'desktop', device:await options.device?.(client.serverUrl) }, input.signal);
    let encoded: string | undefined, complete = false;
    try {
      input.signal.throwIfAborted();
      if (!await options.open(started.verificationUriComplete)) throw Object.assign(new Error('login-cancelled'), { reason: 'login-cancelled' });
      const token = await client.poll(started, input.signal);
      const connection = { serverUrl: issuer, accessToken: token.accessToken };
      input.signal.throwIfAborted();
      encoded = JSON.stringify({ ...connection, expiresAt: token.expiresAt ?? token.apiKey.expiresAt });
      await options.secrets.store(key, encoded);
      input.signal.throwIfAborted();
      complete = true;
      return connection;
    } finally {
      if (!complete) {
        if (encoded && await options.secrets.get(key) === encoded) await options.secrets.delete(key);
        await client.cancel(started.deviceCode).catch(() => undefined);
      }
    }
  };
}
