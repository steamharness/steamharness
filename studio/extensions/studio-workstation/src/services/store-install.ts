import { createStoreInstaller as createInstaller, installStoreArchive as installArchive } from '../store-install.mts';
import * as projectArchive from '@steamharness/project-manifest/archive-node';
import { createStoreArchiveReader } from '../../../../../shared/project-manifest/store-archive.ts';
import type { InternalLayerHost, VscodeUri } from './vscode-types.ts';

export { StoreDownloadError, storeId } from '../store-install.mts';

export const readStoreArchive = createStoreArchiveReader(projectArchive);

export function createStoreInstaller(host: Pick<InternalLayerHost, 'account' | 'vscode' | 'projects'> & Partial<Pick<InternalLayerHost, 'output'>>) {
  return createInstaller<VscodeUri>(host, readStoreArchive);
}

export function installStoreArchive(...[response, release, parent, check, report, options]: Parameters<typeof installArchive>) {
  return installArchive(response, release, parent, check, report, options, readStoreArchive);
}
