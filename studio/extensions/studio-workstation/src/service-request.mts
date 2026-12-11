interface Connection {
  accessToken: string;
  serverUrl: string;
}
interface AccountConnection {
  getConnection?: () => Connection | undefined;
}

export class StudioHttpError extends Error {
  readonly status: number;
  constructor(status: number) { super(`Studio service: ${status}`); this.status = status; }
}

export function serviceOrigin(raw: string): string {
  const url = new URL(raw);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
    !(url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) throw new Error('Invalid Studio server origin');
  return url.origin;
}

/** The extension owns credentials, and no request or late result crosses the account boundary. */
export function accountRequest(account: AccountConnection | undefined, binding = account?.getConnection?.()) {
  if (!binding) throw new Error('Studio sign-in required');
  const { accessToken, serverUrl } = binding;
  const origin = serviceOrigin(serverUrl);
  const check = () => {
    const active: Connection | undefined = account?.getConnection?.();
    if (active?.accessToken !== accessToken || active.serverUrl !== serverUrl) throw new Error('Studio account changed');
  };
  return { origin, check, async fetch(path: string, options?: RequestInit, readError?: (response: Response) => Promise<StudioHttpError>) {
    check();
    if (!path.startsWith('/api/') || new URL(path, origin).origin !== origin) throw new Error('Invalid API route');
    const response = await fetch(origin + path, { ...options, credentials: 'omit', redirect: 'error', signal: options?.signal ?? AbortSignal.timeout(12_000),
      headers: { ...options?.headers, Authorization: `Bearer ${accessToken}` } });
    try {
      check();
      if (!response.ok) {
        const error = readError ? await readError(response) : new StudioHttpError(response.status);
        check();
        throw error;
      }
    } catch (error) {
      if (!response.bodyUsed) await response.body?.cancel().catch(() => undefined);
      throw error;
    }
    return response;
  } };
}

export async function responseData<T>(response: Response): Promise<T> {
  if (!response.ok) throw new StudioHttpError(response.status);
  const body = await response.json() as { errCode?: number; data?: T };
  if (body.errCode !== 0 || !body.data) throw new Error('Invalid Studio service response');
  return body.data;
}
