import { t, locale } from './localization';
import { AuthError, normalizeProjectServerUrl, type Connection } from './workflow-auth-client';
import type { ProjectCardMetadata } from '@steamharness/project-card-metadata';
import type { ProjectEntry } from '@steamharness/project-manifest';

export interface ServerProject {
  id: string; name: string; entries: ProjectEntry[]; defaultEntry: string; projectCard?: ProjectCardMetadata; latest: string | null;
  access?: {effectiveRole:'guest'|'developer'|'maintainer'|'owner'|null;capabilities:string[];sources:Array<{type:string;id:string;role:string}>};
  groupId?:string|null;
  sourceDownload?: { allowed: boolean; available: boolean; target: string | null };
}
export interface ServerProjectVersion {
  version: string; latest: boolean; createdAt?: string; releaseLog?: string; sourceHash?: string;
  createdByProfile?: { displayName: string; email: string };
  entries: ProjectEntry[];
  defaultEntry: string;
}
export interface ServerProjectVersions {
  id: string; name: string; latest: string | null; versions: ServerProjectVersion[];
}
export interface VersionsState {
  type: 'versions-state'; generation: number; signedIn: boolean; loading: boolean; busy: boolean;
  project?: { id: string; name: string; uri: string };
  localVersion?: string; versions: ServerProjectVersion[];
  update?: ProjectVersionStatus;
  canDownload: boolean; transfersAvailable: boolean; error?: string; downloadProgress?: string;
}
export interface ProjectVersionStatus {
  status: 'source' | 'checking' | 'signed-out' | 'unavailable' | 'unpublished' | 'current' | 'upgrade' | 'ahead' | 'different';
  localVersion?: string; serverVersion?: string; canDownload: boolean; checking?: boolean; busy?: boolean;
}
export function compareProjectVersions(local?: string, remote?: string): -1 | 0 | 1 | undefined {
  if (!local || !remote || !/^\d+\.\d+\.\d+$/.test(local) || !/^\d+\.\d+\.\d+$/.test(remote)) { return undefined; }
  const left = local.split('.').map(BigInt), right = remote.split('.').map(BigInt);
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) { return left[index] < right[index] ? -1 : 1; }
  }
  return 0;
}
export interface UpdatedServerProject {
  projects: DownloadedServerProject[]; backupDirectory: string;
}
export interface DownloadedServerProject {
  id: string; name: string; version: string; directory: string;
}
export interface ServerProjectShare {
  id: string; name: string; version: string; createdAt: string; releaseLog?: string; sourceHash: string;
}

export function parseServerProjectShareLink(value: string): { serverUrl: string; id: string; version: string } {
  try {
    const url = new URL(value.trim());
    normalizeProjectServerUrl(url.href);
    const match = /^(.*)\/share\/projects\/([^/]+)\/([^/]+)\/?$/.exec(url.pathname);
    if (match) {
      const id = decodeURIComponent(match[2]), version = decodeURIComponent(match[3]);
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) && /^\d+\.\d+\.\d+$/.test(version)) {
        return { serverUrl: normalizeProjectServerUrl(`${url.origin}${match[1]}`), id, version };
      }
    }
  } catch { /* Invalid URLs use the same credential-free error. */ }
  throw new Error(t('Enter a valid project share link.'));
}
export type UploadRevisions = Record<string, number>;
export interface ProjectTransferProgress { message: string; committing?: boolean; stage?: 'downloading' | 'verifying' | 'extracting' | 'preparing' }
export class ProjectPublishUnconfirmedError extends Error {}
interface ProjectPublication {
  releaseLog: string;
  expectedVersion: string;
  expectedSourceHash: string;
  expectedConfigurationRevisions: Record<string, number>;
}
export type ProjectRegistration = { state: 'unregistered' } | { state: 'registered'; canUpload: boolean };
class ProjectApiError extends AuthError {
  constructor(message: string, status: number, readonly apiErrorCode: number, readonly code?: string) { super(message, status); }
}
/** A proxy's 404 page, a network error or a denied request is not evidence that a new ID is needed. */
export function isUnregisteredProjectError(error: unknown): boolean {
  return error instanceof ProjectApiError && error.status === 404 && error.apiErrorCode === 404;
}
export interface ProjectPreparation {
  jobId: string; projectId: string; status: 'queued' | 'preparing' | 'success' | 'failed';
  stage: string; failureReason?: string;
  result?: { projectId: string; sourceHash: string };
}

class ProjectReadConnectionError extends AuthError {}

export function isTransientProjectRead(error: unknown): boolean {
  return error instanceof ProjectReadConnectionError ||
    (error instanceof ProjectApiError && error.status === 503 && error.code === 'connectionInterrupted');
}

export class ProjectServerClient {
  constructor(private readonly connection: Connection, private readonly fetcher: typeof fetch = fetch) {}

  async request<T>(apiPath: string, signal: AbortSignal, body?: object, timeoutMs = 30_000): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const timeout = AbortSignal.timeout(timeoutMs);
      try {
        return await this.requestOnce<T>(apiPath, AbortSignal.any([signal, timeout]), body);
      } catch (error) {
        signal.throwIfAborted();
        if (body) {
          if (timeout.aborted || isTransientProjectRead(error)) {
            throw new AuthError(t('The server connection was interrupted. Check the project on the server before trying again.'));
          }
          throw error;
        }
        if (!timeout.aborted && !isTransientProjectRead(error)) throw error;
        if (attempt === 0) continue;
        if (timeout.aborted) throw new ProjectReadConnectionError(t('The server did not respond in time. Try again.'));
        throw error;
      }
    }
  }

  private async requestOnce<T>(apiPath: string, signal: AbortSignal, body?: object): Promise<T> {
    signal.throwIfAborted();
    let response: Response;
    try {
      response = await this.fetcher(`${normalizeProjectServerUrl(this.connection.serverUrl)}${apiPath}`, {
        method: body ? 'POST' : 'GET', redirect: 'error', signal,
        headers: { Accept: 'application/json', 'Accept-Language': locale(), Authorization: `Bearer ${this.connection.accessToken}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      signal.throwIfAborted();
      throw new ProjectReadConnectionError(t('Cannot connect to SteamHarness Server. Check the server address and network.'));
    }
    let payload: { errCode: number; errMessage?: string; data?: T };
    try { payload = await response.json() as typeof payload; }
    catch (error) {
      signal.throwIfAborted();
      if (error instanceof TypeError) throw new ProjectReadConnectionError(t('Cannot connect to SteamHarness Server. Check the server address and network.'));
      throw new AuthError(t('The server returned an invalid response.'), response.status);
    }
    signal.throwIfAborted();
    if (!payload || typeof payload !== 'object' || typeof payload.errCode !== 'number') {
      throw new AuthError(t('The server returned an invalid response.'), response.status);
    }
    if (!response.ok || payload.errCode !== 0 || payload.data === undefined) {
      const details = payload.data as { code?: unknown } | undefined;
      const message = response.status === 403 && details?.code === 'projectUploadPermissionRequired'
        ? t('Ask a system administrator for project upload permission.')
        : response.status === 403 ? t('Your project or group role does not allow this operation.') : response.status === 401 ? t('Sign-in expired. Sign in again.')
        : payload.errMessage || t('SteamHarness Server request failed ({0}).', response.status);
      throw new ProjectApiError(message.replaceAll(this.connection.accessToken, '[redacted]'), response.status, payload.errCode,
        typeof details?.code === 'string' ? details.code : undefined);
    }
    return payload.data;
  }

  async projects(signal: AbortSignal): Promise<ServerProject[]> {
    const items:ServerProject[]=[];
    for(let page=1;;page++) {const result=await this.request<{items:ServerProject[];total:number}>(`/api/projects?page=${page}&pageSize=100`,signal);items.push(...result.items);if(items.length>=result.total||!result.items.length)return items;}
  }
  async groups(signal:AbortSignal):Promise<Array<{id:string;name:string}>> {
    const items:Array<{id:string;name:string}>=[];
    for(let page=1;;page++){const result=await this.request<{items:Array<{id:string;name:string}>;total:number}>(`/api/groups?minRole=developer&pageSize=100&page=${page}`,signal);items.push(...result.items);if(items.length>=result.total||!result.items.length)return items;}
  }
  async registration(id: string, signal: AbortSignal): Promise<ProjectRegistration> {
    let project: ServerProject;
    try { project = await this.request(`/api/projects/${encodeURIComponent(id)}`, signal); }
    catch (error) {
      if (isUnregisteredProjectError(error)) return { state: 'unregistered' };
      throw error;
    }
    if (typeof project?.id !== 'string' || project.id.toLowerCase() !== id.toLowerCase() || !Array.isArray(project.access?.capabilities)) {
      throw new Error(t('The server returned an invalid response.'));
    }
    return { state: 'registered', canUpload: ['upload', 'publish'].every(capability => project.access!.capabilities.includes(capability)) };
  }
  async uploadCheck(id: string, version: string, signal: AbortSignal): Promise<
    { state: 'unregistered' } | { state: 'registered'; canUpload: boolean; versionExists: boolean; publicationRevisions?: UploadRevisions }
  > {
    try {
      const data = await this.request<{ id: string; version: string; canUpload: boolean; versionExists: boolean; publicationRevisions: UploadRevisions }>(
        `/api/projects/${encodeURIComponent(id)}/upload-check?version=${encodeURIComponent(version)}`, signal);
      if (data?.id !== id || data.version !== version || typeof data.canUpload !== 'boolean' || typeof data.versionExists !== 'boolean' ||
        !data.publicationRevisions || typeof data.publicationRevisions !== 'object' || Array.isArray(data.publicationRevisions) ||
        !Object.values(data.publicationRevisions).every(n => Number.isSafeInteger(n) && n >= 0)) {
        throw new Error(t('The server returned an invalid response.'));
      }
      return { state: 'registered', canUpload: data.canUpload, versionExists: data.versionExists, publicationRevisions: data.publicationRevisions };
    } catch (error) {
      if (!(error instanceof AuthError && error.status === 404)) throw error;
    }
    // Earlier servers do not have upload-check. Confirm registration on their project endpoint.
    const registration = await this.registration(id, signal);
    if (registration.state === 'unregistered') return registration;
    if (!registration.canUpload) return { ...registration, versionExists: false };
    const detail = await this.versions(id, signal);
    if (detail?.id?.toLowerCase() !== id.toLowerCase() || !Array.isArray(detail.versions)) throw new Error(t('The server returned an invalid response.'));
    return { ...registration, versionExists: detail.versions.some(item => item.version === version) };
  }
  versions(id: string, signal: AbortSignal): Promise<ServerProjectVersions> {
    return this.request(`/api/projects/${encodeURIComponent(id)}/versions`, signal);
  }
  async publishVersion(id: string, publication: ProjectPublication, signal: AbortSignal,
    progress: (value: ProjectTransferProgress) => void): Promise<void> {
    signal.throwIfAborted();
    const unconfirmed = (cause: unknown) => new ProjectPublishUnconfirmedError(
      t('Could not confirm version {0}. Check the server’s Versions page before trying again.', publication.expectedVersion), { cause });
    progress({ message: t('Publishing project version'), committing: true });
    let failure: unknown;
    try {
      const result = await this.request<{ version: string }>(`/api/projects/${encodeURIComponent(id)}/publish`, signal, publication, 120_000);
      if (result?.version === publication.expectedVersion) return;
      failure = new Error(t('The server returned an invalid response.'));
    } catch (error) {
      if (signal.aborted) throw unconfirmed(signal.reason);
      const status = error instanceof AuthError ? error.status : undefined;
      if (status && status >= 400 && status < 500 && status !== 408) throw error;
      failure = error;
    }

    // A lost or late response can follow a successful write. Only repeat the read.
    progress({ message: t('Confirming the published version'), committing: true });
    const check = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    while (!check.aborted) {
      const detail = await this.versions(id, check).catch(() => undefined);
      if (signal.aborted) throw unconfirmed(signal.reason);
      const version = detail?.id === id && Array.isArray(detail.versions)
        ? detail.versions.find(item => item?.version === publication.expectedVersion) : undefined;
      if (version) {
        if (version.sourceHash === publication.expectedSourceHash && (version.releaseLog ?? '') === publication.releaseLog.trim()) return;
        throw new Error(t('Version {0} exists on the server with different files or release notes.', publication.expectedVersion));
      }
      if (!check.aborted) await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw unconfirmed(signal.aborted ? signal.reason : failure);
  }

  configurations<T>(id: string, entryId: string, target: string, signal: AbortSignal, call: Record<string, unknown> = { action: 'get' }): Promise<T> {
    const address = `/api/projects/${encodeURIComponent(id)}/configurations`;
    if (call.action === 'get') {
      return this.request(`${address}?entryId=${encodeURIComponent(entryId)}&target=${encodeURIComponent(target)}`, signal);
    }
    return this.request(address, signal, { entryId, target, call });
  }
  sourceShare(id: string, version: string, signal: AbortSignal): Promise<ServerProjectShare> {
    return this.request(`/api/projects/${encodeURIComponent(id)}/source-share?target=${encodeURIComponent(version)}`, signal);
  }
}
