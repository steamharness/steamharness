import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isNewerStoreVersion, storeId } from './store-install.mts';
import { responseData } from './service-request.mts';

export function createStoreUpdateDetector(getServer: () => string, fetcher = fetch) {
  const listings = new Map<string, { expires: number; version: Promise<string | undefined> }>();
  return async (directory: string): Promise<string | undefined> => {
    const manifest = await readFile(path.join(directory, 'steamharness.json'), 'utf8').then(text => JSON.parse(text), () => undefined);
    const installation = manifest?.storeInstall;
    if (!installation || typeof installation.entryId !== 'string' || !storeId.test(installation.entryId)) return;
    const server = new URL(getServer());
    if (server.origin !== installation.origin || !['https:', 'http:'].includes(server.protocol) || server.username || server.password) return;
    const url = new URL(`/api/store/entries/${installation.entryId}`, server);
    let listing = listings.get(url.href);
    if (!listing || listing.expires <= Date.now()) {
      if (listings.size >= 128) listings.delete(listings.keys().next().value!);
      listing = {
        expires: Date.now() + 60_000,
        version: fetcher(url, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(8_000) })
          .then(responseData<{ id: string; version: string; downloadsEnabled?: boolean }>)
          .then(entry => entry.id === installation.entryId && entry.downloadsEnabled !== false ? entry.version : undefined)
          .catch(() => undefined),
      };
      listings.set(url.href, listing);
    }
    const version = await listing.version;
    if (new URL(getServer()).origin === server.origin && isNewerStoreVersion(version, manifest.version)) return version;
  };
}

interface StoreUpdateHost<Registration> {
  getServer(): string;
  directory(target: unknown): string | undefined;
  signedIn(): boolean;
  signIn(): PromiseLike<unknown>;
  upgrade(directory: string): Promise<boolean>;
  warn(error: unknown): unknown;
  register(command: string, handler: (target?: unknown) => unknown): Registration;
}

export function registerStoreProjectUpdates<Registration>(host: StoreUpdateHost<Registration>) {
  const detect = createStoreUpdateDetector(host.getServer);
  return [
    host.register('studio.internalGetStoreProjectUpdate', async target => {
      const directory = host.directory(target);
      return directory ? await detect(directory).catch(() => undefined) : undefined;
    }),
    host.register('studio.upgradeStoreInstallation', async target => {
      const directory = host.directory(target);
      if (!directory) return false;
      try {
        if (!host.signedIn()) await host.signIn();
        return host.signedIn() && await host.upgrade(directory);
      } catch (error) { host.warn(error); return false; }
    }),
  ];
}