import { lstat, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { t } from '../localization.ts';
import { isNewerStoreVersion, StoreDownloadError, storeId } from '../store-install.mts';
import { accountRequest, responseData, StudioHttpError } from './studio-platform.ts';
import { storeDeveloperName } from '../store-developer.mts';
import { selectedStoreServer, storeUrl } from './store.ts';
import type { InternalLayerHost } from './vscode-types.ts';
import type { createStoreInstaller } from './store-install.ts';
import type { registerStorePublisher } from './store-publish.ts';
import type { StudioControlPermissionPolicy } from '../studio-control-bridge.ts';

export const storeOperations = {
  'studio.store.search': ['query', 'type', 'page'],
  'studio.store.get': ['entryId'],
  'studio.store.status': ['projectDir'],
  'studio.store.download': ['entryId', 'version', 'parentDir'],
  'studio.store.update': ['entryId', 'projectDir'],
  'studio.store.publish': ['projectDir', 'action', 'title', 'description', 'usesSystemAI', 'revisionId', 'version'],
};

export interface StoreControlServices {
  catalog?: ReturnType<typeof createStoreCatalog>;
  publish?: ReturnType<typeof registerStorePublisher>;
}

export interface StoreScope {
  signal: AbortSignal;
  check(): void;
  resolve(path: string): Promise<string>;
  policy: StudioControlPermissionPolicy;
}

interface Listing {
  developerName?: string;
  id: string; title: string; description: string; version: string; usesSystemAI: boolean;
  defaultEntry: string; entries: { entryId: string; name: string; type: string }[];
  downloadsEnabled?: boolean;
}
interface Release { id: string; version: string; size: number; createdAt: string }

const versionPattern = /^\d+\.\d+\.\d+$/;
const validVersion = (value: unknown): value is string => typeof value === 'string' && value.length <= 64 && versionPattern.test(value);
const invalid = () => new Error(t('Unsupported Studio Control operation or parameters.'));
const unavailable = () => new Error(t('Store operations are unavailable.'));
const login = () => new Error(t('Sign in to Studio to continue with the Store.'));

async function localManifest(directory: string) {
  const file = join(directory, 'steamharness.json');
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > 2_000_000 || await realpath(directory) !== directory) throw invalid();
  return JSON.parse(await readFile(file, 'utf8')) as {
    id: string; version: string; storeInstall?: { origin: string; entryId: string; releaseId: string };
  };
}

export function createStoreCatalog({ account, projects, vscode }: Pick<InternalLayerHost, 'account' | 'projects' | 'vscode'>,
  installer: ReturnType<typeof createStoreInstaller>) {
  return async (action: 'search' | 'get' | 'download' | 'update' | 'status', scope: StoreScope,
    options: { entryId?: string; query?: string; type?: string; page?: number; projectDir?: string; parentDir?: string; version?: string; installationOrigin?: string }) => {
    const origin = selectedStoreServer(account);
    if ((action === 'status' || action === 'update') && options.installationOrigin !== origin) {
      throw new Error(t('This installation belongs to a different Store. Check the signed-in server.'));
    }
    const connection = account?.getConnection?.();
    const auth = connection && accountRequest(account, connection);
    if (!auth && (action === 'download' || action === 'update')) throw login();
    const check = () => {
      scope.check();
      auth?.check();
      if (selectedStoreServer(account) !== origin || (!auth && account?.getConnection?.())) throw unavailable();
    };
    const read = async <T>(suffix: string) => {
      check();
      const response = await fetch(`${origin}/api/store/entries${suffix}`, {
        credentials: 'omit', redirect: 'error', signal: AbortSignal.any([scope.signal, AbortSignal.timeout(12_000)]),
      });
      const data = await responseData<T>(response);
      check();
      return data;
    };
    const summarize = (item: Listing, detail = false) => {
      if (!storeId.test(item.id) || !validVersion(item.version) || typeof item.title !== 'string' || typeof item.description !== 'string') throw unavailable();
      return { entryId: item.id, title: item.title, developerName: storeDeveloperName(item.developerName),
        version: item.version, description: item.description.slice(0, detail ? 30_000 : 300),
        usesSystemAI: item.usesSystemAI, defaultEntry: item.defaultEntry,
        entries: item.entries.map(({ entryId, name, type }) => ({ entryId, name, type })),
        listingUrl: storeUrl({ serverUrl: origin, configuredUrl: process.env.STEAMHARNESS_STUDIO_INTERNAL_STORE_URL, project: { id: item.id } }) };
    };
    try {
      if (action === 'search') {
        const params = new URLSearchParams({ page: String(options.page ?? 1), pageSize: '12' });
        if (options.query) params.set('q', options.query);
        if (options.type) params.set('type', options.type);
        const { items, total, page, pageSize } = await read<{ items: Listing[]; total: number; page: number; pageSize: number }>(`?${params}`);
        return { items: items.map(item => summarize(item)), total, page, pageSize };
      }
      const { entryId, projectDir } = options;
      if (!entryId || !storeId.test(entryId)) throw invalid();
      if (action === 'download') {
        const result = await installer.transferForAssistant(entryId, { version: options.version, parentDir: options.parentDir, signal: scope.signal, check });
        check();
        return result ? { status: 'installed', entryId, ...result } : { status: 'cancelled' };
      }
      const item = await read<Listing>(`/${entryId}`);
      if (item.id !== entryId || !validVersion(item.version)) throw unavailable();
      const downloadsEnabled = item.downloadsEnabled !== false;
      const installation = async (directory: string) => {
        const { id, version, storeInstall } = await localManifest(directory);
        if (!storeId.test(id) || !validVersion(version) || storeInstall?.origin !== origin || storeInstall.entryId !== entryId
          || !storeId.test(storeInstall.releaseId)) throw invalid();
        return { projectDir: directory, projectId: id, version, entryId, developerName: storeDeveloperName(item.developerName), latestVersion: item.version, downloadsEnabled,
          updateAvailable: downloadsEnabled && isNewerStoreVersion(item.version, version) };
      };
      if (action === 'get') {
        const installations = [];
        for (const path of projects?.listStoreInstallations?.(entryId) ?? []) {
          try { installations.push(await installation(await scope.resolve(path))); }
          catch { check(); } // Omit inaccessible or stale library records.
        }
        const releases = auth && await auth.fetch(`/api/store/entries/${entryId}/technical`, {
          signal: AbortSignal.any([scope.signal, AbortSignal.timeout(12_000)]),
        }).then(responseData<{ releases: Release[] }>);
        check();
        return { ...summarize(item, true), downloadsEnabled, installations, signedIn: !!auth,
          releases: releases?.releases.map(({ id, version, size, createdAt }) => ({ releaseId: id, version, size, createdAt })) };
      }
      if (!projectDir) throw invalid();
      const local = await installation(projectDir);
      check();
      if (action === 'status') return { kind: 'installation', ...local };
      if (!downloadsEnabled) throw new StoreDownloadError('downloadsPaused');
      if (!local.updateAvailable) return { status: 'noUpdate', ...local };
      const result = await installer.transferForAssistant(entryId, { upgradeDirectory: projectDir, signal: scope.signal, check });
      check();
      return result ? { status: 'updated', entryId, ...result } : { status: 'cancelled' };
    } catch (error) {
      check();
      if (error instanceof StoreDownloadError) throw new Error(error.describe(vscode.env.language.startsWith('zh')));
      if (error instanceof StudioHttpError && error.status === 401) throw login();
      if (error instanceof StudioHttpError && error.status === 404) throw new Error(t('The Store project or version is unavailable.'));
      if (error instanceof Error && (error.message === t('An older Studio project manager is still running. Reopen Studio after it exits.')
        || error.message === t('Save the project files before upgrading.'))) throw error;
      // Installer diagnostics may include subprocess output. Never forward them to the model.
      throw new Error(t('Store operation failed. Check the project, connection and Studio transfer details.'));
    }
  };
}

export async function executeStoreControl(services: StoreControlServices | undefined, operation: string, input: Record<string, unknown>, scope: StoreScope) {
  if (scope.policy === 'read-only' && !['studio.store.search', 'studio.store.get', 'studio.store.status'].includes(operation)) {
    throw new Error(t('Read-only mode does not allow Store changes.'));
  }
  const text = (key: string) => {
    const value = input[key];
    if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw invalid();
    return value.trim();
  };
  const entry = () => {
    const id = text('entryId');
    if (!storeId.test(id)) throw invalid();
    return id.toLowerCase();
  };
  const catalog = services?.catalog;
  if (!catalog && operation !== 'studio.store.publish' && operation !== 'studio.store.status') throw unavailable();
  if (operation === 'studio.store.search') {
    const query = input.query === undefined ? undefined : text('query');
    const type = input.type === undefined ? undefined : text('type');
    const page = input.page === undefined ? 1 : input.page;
    if ((query && query.length > 200) || (type && !['workflow', 'bot', 'kanban'].includes(type)) || typeof page !== 'number'
      || !Number.isSafeInteger(page) || page < 1 || page > 100_000) throw invalid();
    return catalog!('search', scope, { query, type, page });
  }
  if (operation === 'studio.store.get') return catalog!('get', scope, { entryId: entry() });
  if (operation === 'studio.store.download') {
    const version = input.version === undefined ? undefined : text('version');
    if (version && !validVersion(version)) throw invalid();
    const parentDir = input.parentDir !== undefined ? await scope.resolve(text('parentDir'))
      : scope.policy === 'auto' ? undefined : await scope.resolve('.');
    return catalog!('download', scope, { entryId: entry(), version, parentDir });
  }
  const projectDir = await scope.resolve(text('projectDir'));
  const { storeInstall } = await localManifest(projectDir);
  scope.check();
  if (operation === 'studio.store.update' || (operation === 'studio.store.status' && storeInstall)) {
    if (!storeInstall || !storeId.test(storeInstall.entryId) || (operation === 'studio.store.update' && storeInstall.entryId !== entry())) throw invalid();
    if (!catalog) throw unavailable();
    return catalog(operation === 'studio.store.update' ? 'update' : 'status', scope, { entryId: storeInstall.entryId, projectDir, installationOrigin: storeInstall.origin });
  }
  if (storeInstall || !services?.publish) throw unavailable();
  if (operation === 'studio.store.status') return services.publish(projectDir, { action: 'status' }, scope);
  const action = text('action');
  const fields = action === 'saveProfile' ? ['title', 'description', 'usesSystemAI', 'revisionId']
    : action === 'submitProfile' ? ['revisionId'] : action === 'submitCode' ? ['version'] : [];
  if (Object.keys(input).some(key => !['action', 'projectDir', ...fields].includes(key))) throw invalid();
  if (action === 'apply') return services.publish(projectDir, { action }, scope);
  if (action === 'submitCode' && validVersion(input.version)) return services.publish(projectDir, { action, version: input.version }, scope);
  const revisionId = input.revisionId === undefined ? undefined : text('revisionId');
  if (revisionId && !storeId.test(revisionId)) throw invalid();
  if (action === 'submitProfile' && revisionId) return services.publish(projectDir, { action, revisionId }, scope);
  if (action === 'saveProfile' && typeof input.usesSystemAI === 'boolean') return services.publish(projectDir, {
    action, revisionId, title: text('title'), description: text('description'), usesSystemAI: input.usesSystemAI,
  }, scope);
  throw invalid();
}
