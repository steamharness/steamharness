import './localization-host';
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { localDataHome } from '@steamharness/project-manifest/node';
import * as vscode from 'vscode';
import { activate as activateWorkstation } from './extension';
import { createProjectRuntime } from './workflow-runtime-node';
import { activateProjectAccount } from './workflow-auth';
import { nodeDeviceIdentity } from '../../../../shared/server-auth/node';
import { LocalProjectGrantStorage, LocalUserModelStorage, withUserModelWriteLock } from './user-models-node';
import { activateNodeRuntime } from './node-runtime-host';
import { remoteAccessHandler, usingStudioWeb } from './remote-access-node';
import { LocalAccountSessions } from './account-sessions-node';
import { NodeAccountWorkspace } from './account-workspace-data-node';
import { ProjectDependencies } from './project-dependencies-node';
import { registerDesktopLibraryPreview } from './desktop-library-preview';
import { DEFAULT_STEAMHARNESS_SERVER_URL, studioAuthChannel } from './studio-service-channel';
import { activateServices } from './services/activate';
import type { StoreControlServices } from './services/store-control';
import { registerStoreExtensions } from './store-extensions-node';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const storage = context.globalStorageUri;
  const serverUrl = process.env.STEAMHARNESS_STUDIO_INTERNAL_SERVER_URL || DEFAULT_STEAMHARNESS_SERVER_URL;
  const desktopSessions = vscode.env.uiKind === vscode.UIKind.Desktop && !vscode.env.remoteName
    && storage && (storage.scheme === 'file' || storage.scheme === 'vscode-userdata') && isAbsolute(storage.fsPath)
    ? new LocalAccountSessions(join(localDataHome(), 'studio', 'desktop-auth')) : undefined;
  const modelsDirectory = desktopSessions ? join(localDataHome(), 'studio', 'user-models') : undefined;
  const modelStorage = modelsDirectory ? new LocalUserModelStorage(modelsDirectory) : undefined;
  const grantStorage = storage && isAbsolute(storage.fsPath) ? new LocalProjectGrantStorage(
    desktopSessions ? join(localDataHome(), 'studio', 'project-access') : join(storage.fsPath, 'project-access')) : undefined;
  if (grantStorage) context.subscriptions.push(grantStorage);
  if (desktopSessions) context.subscriptions.push(desktopSessions);
  if (modelStorage) context.subscriptions.push(modelStorage);
  if (vscode.env.uiKind === vscode.UIKind.Desktop && !vscode.env.remoteName && await vscode.commands.executeCommand('studio.internalIsLaunchpad').then(v => v === true, () => false)) {
    registerDesktopLibraryPreview(context, studioAuthChannel, true, serverUrl, desktopSessions);
  }
  await activateNodeRuntime(context);
  const account = await activateProjectAccount(context, run => withUserModelWriteLock(modelsDirectory ?? context.globalStorageUri.fsPath, run), true,
    serverUrl, value => createHash('sha256').update(value).digest('hex'), remoteAccessHandler(), desktopSessions,
    !vscode.env.remoteName && vscode.env.uiKind === vscode.UIKind.Desktop || usingStudioWeb() ? owner => new NodeAccountWorkspace(owner) : undefined,
    desktopSessions ? server=>nodeDeviceIdentity(join(localDataHome(),'studio','device-identities'),server,'studio',studioAuthChannel) : undefined,
    modelStorage, grantStorage);
  registerStoreExtensions(context, () => account.getState().serverUrl || serverUrl);
  const store: StoreControlServices = {};
  const runtime = createProjectRuntime(context, account, store);
  if (account.sharesWorkspace) account.setProjectDependencies(new ProjectDependencies(
    () => account.workspaceRestoring ? undefined : account.workspace(),
    directory => !!runtime.isBuiltinProjectDirectory?.(directory), () => account.getState().serverUrl || serverUrl));
  return activateWorkstation(context, runtime, account, host => activateServices(host, store));
}
