import { registerNotifications } from './notification-service-node';
import './localization-host';
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { localDataHome, prepareLocalDirectory } from '@steamharness/project-manifest/node';
import * as vscode from 'vscode';
import { desktopProfileFolderName } from '../../../scripts/desktop-profile.mts';
import { activate as activateWorkstation } from './extension';
import { createProjectRuntime } from './workflow-runtime-node';
import { activateProjectAccount } from './workflow-auth';
import { nodeDeviceIdentity } from '../../../../shared/server-auth/node';
import { LocalProjectGrantStorage, LocalUserModelStorage, withUserModelWriteLock } from './user-models-node';
import { activateNodeRuntime } from './node-runtime-host';
import { remoteAccessHandler, usingStudioWeb } from './remote-access-node';
import { LocalAccountSessions } from './account-sessions-node';
import { NodeAccountWorkspace } from './account-workspace-data-node';
import { registerDesktopLibraryPreview } from './desktop-library-preview';
import { DEFAULT_STEAMHARNESS_SERVER_URL, studioAuthChannel } from './studio-service-channel';
import { activateServices } from './services/activate';
import type { StoreControlServices } from './services/store-control';
import { registerStoreExtensions } from './store-extensions-node';
import { t } from './localization';

function desktopProfileDirectories() {
  const folder = desktopProfileFolderName(process.env.STEAMHARNESS_STUDIO_PROFILE);
  if (!folder) throw new Error(t('Invalid STEAMHARNESS_STUDIO_PROFILE. Use 1 to 32 lowercase letters, digits or hyphens, starting with a letter or digit.'));
  const root = localDataHome();
  const named = folder !== 'studio';
  const profilePath = (name: string) => {
    const directory = join(root, folder, name);
    return named ? prepareLocalDirectory(directory) : directory;
  };
  return {
    named,
    shared: join(root, 'studio'),
    auth: profilePath('desktop-auth'),
    models: profilePath('user-models'),
    devices: profilePath('device-identities'),
  };
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const storage = context.globalStorageUri;
  const serverUrl = process.env.STEAMHARNESS_STUDIO_INTERNAL_SERVER_URL || DEFAULT_STEAMHARNESS_SERVER_URL;
  const desktop = vscode.env.uiKind === vscode.UIKind.Desktop && !vscode.env.remoteName
    && storage && (storage.scheme === 'file' || storage.scheme === 'vscode-userdata') && isAbsolute(storage.fsPath)
    ? desktopProfileDirectories() : undefined;
  const desktopSessions = desktop ? new LocalAccountSessions(desktop.auth) : undefined;
  const modelStorage = desktop ? new LocalUserModelStorage(desktop.models) : undefined;
  const grantStorage = storage && isAbsolute(storage.fsPath) ? new LocalProjectGrantStorage(
    join(desktop?.shared ?? storage.fsPath, 'project-access')) : undefined;
  // Grants remain account-scoped and shared. Keep the same lock as existing desktop hosts.
  const lockDirectory = desktop ? join(desktop.shared, 'user-models') : storage?.fsPath;
  if (grantStorage) context.subscriptions.push(grantStorage);
  if (desktopSessions) context.subscriptions.push(desktopSessions);
  if (modelStorage) context.subscriptions.push(modelStorage);
  const launchpad = vscode.env.uiKind === vscode.UIKind.Desktop && !vscode.env.remoteName &&
    await vscode.commands.executeCommand('studio.internalIsLaunchpad').then(v => v === true, () => false);
  if (launchpad) {
    registerDesktopLibraryPreview(context, studioAuthChannel, true, serverUrl, desktopSessions);
  }
  await activateNodeRuntime(context, { launchpad });
  const account = await activateProjectAccount(context, lockDirectory ? run => withUserModelWriteLock(lockDirectory, run) : undefined, true,
    serverUrl, value => createHash('sha256').update(value).digest('hex'), remoteAccessHandler(), desktopSessions,
    !vscode.env.remoteName && vscode.env.uiKind === vscode.UIKind.Desktop || usingStudioWeb() ? owner => new NodeAccountWorkspace(owner) : undefined,
    desktop ? server => nodeDeviceIdentity(desktop.devices, server, 'studio', studioAuthChannel) : undefined,
    modelStorage, grantStorage, { migrateLegacyModels: !desktop?.named });
  registerNotifications(context,account);
  registerStoreExtensions(context, () => account.getState().serverUrl || serverUrl, account);
  const store: StoreControlServices = {};
  const runtime = createProjectRuntime(context, account, store);
  return activateWorkstation(context, runtime, account, host => activateServices(host, store));
}
