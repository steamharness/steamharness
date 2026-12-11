export interface RemoteProjectConnection {
  serverUrl: string;
  accessToken: string;
}

export interface RemoteProject {
  id: string;
  name: string;
  definitionId: string | null;
  online: boolean;
  owner: boolean;
  entries: { entryId: string; type: string }[];
}
export const remoteProjectIdPattern = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/u;
export async function requestRemoteProject<T>(connection: RemoteProjectConnection, path: string, body?: object, signal = AbortSignal.timeout(8000)): Promise<T> {
  const issuer = new URL(connection.serverUrl);
  const localDevelopment = issuer.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(issuer.hostname);
  if (issuer.protocol !== 'https:' && !localDevelopment) throw new Error('Remote projects require HTTPS or a local development address.');
  const response = await fetch(`${issuer.origin}/api/remote-projects${path}`, {
    method: body ? 'POST' : 'GET', redirect: 'error', credentials: 'omit', signal,
    headers: { Authorization: `Bearer ${connection.accessToken}`, ...(body && { 'Content-Type': 'application/json' }) },
    ...(body && { body: JSON.stringify(body) }),
  });
  const payload: unknown = await response.json().catch(() => undefined);
  const value = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
  if (!response.ok || value.errCode !== 0) {
    throw Object.assign(new Error(typeof value.errMessage === 'string' ? value.errMessage : `Remote project HTTP ${response.status}`), { status: response.status });
  }
  return value.data as T;
}

export interface RemoteProjectClient {
  open(connection: RemoteProjectConnection, project: Pick<RemoteProject, 'id'>): Promise<void>;
  add(connection: RemoteProjectConnection, value?: string): Promise<void>;
}
