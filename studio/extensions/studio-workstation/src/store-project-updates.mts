import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isNewerStoreVersion, storeId, type StoreUpgradeInteraction, type StoreUpgradePhase } from './store-install.mts';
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

export interface StoreUpgradeStatus {
  phase: StoreUpgradePhase;
  version?: string;
}

interface StoreUpdateHost<Registration> {
  getServer(): string;
  directory(target: unknown): string | undefined;
  signedIn(): boolean;
  signIn(): PromiseLike<unknown>;
  upgrade(directory: string, interaction: StoreUpgradeInteraction): Promise<boolean>;
  publish(target: unknown, status: StoreUpgradeStatus | null): void;
  warn(error: unknown): unknown;
  register(command: string, handler: (target?: unknown) => unknown): Registration;
}

export function registerStoreProjectUpdates<Registration>(host: StoreUpdateHost<Registration>) {
  const detect = createStoreUpdateDetector(host.getServer);
  const active = new Map<string, { status: StoreUpgradeStatus; resume?: () => void }>();
  // A retry owns a fresh job but keeps its original release, target and install policy.
  async function upgrade(target: unknown, retry?: (interaction: StoreUpgradeInteraction) => Promise<boolean>): Promise<boolean> {
    const directory = host.directory(target);
    if (!directory) return false;
    const options = target as { waitForInstall?: boolean; install?: boolean };
    const previous = active.get(directory);
    if (options.install === true) {
      previous?.resume?.();
      return false;
    }
    if (previous) return false;
    const job: { status: StoreUpgradeStatus; resume?: () => void } = { status: { phase: 'downloading' } };
    const report = (phase: StoreUpgradePhase, version?: string) => {
      job.status = { phase, version };
      host.publish(target, job.status);
    };
    active.set(directory, job);
    try {
      report('downloading');
      if (!retry && !host.signedIn()) await host.signIn();
      if (!host.signedIn()) return false;
      const interaction: StoreUpgradeInteraction = {
        report,
        retry: start => upgrade(target, start),
        waitForInstall: options.waitForInstall === true ? async signal => {
          signal.throwIfAborted();
          await new Promise<void>((resolve, reject) => {
            const abort = () => reject(signal.reason);
            signal.addEventListener('abort', abort, { once: true });
            job.resume = () => {
              job.resume = undefined;
              signal.removeEventListener('abort', abort);
              resolve();
            };
          });
        } : undefined,
      };
      return await (retry ? retry(interaction) : host.upgrade(directory, interaction));
    } catch (error) { host.warn(error); return false; }
    finally {
      active.delete(directory);
      host.publish(target, null);
    }
  }

  return [
    host.register('studio.internalGetStoreProjectUpdate', async target => {
      const directory = host.directory(target);
      return directory ? await detect(directory).catch(() => undefined) : undefined;
    }),
    host.register('studio.internalGetStoreProjectUpgradeStatus', target => {
      const directory = host.directory(target);
      return directory ? active.get(directory)?.status : undefined;
    }),
    host.register('studio.upgradeStoreInstallation', target => upgrade(target)),
  ];
}
