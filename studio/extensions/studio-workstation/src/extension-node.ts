import './localization-host';
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { localDataHome } from '@steamharness/project-manifest/node';
import * as vscode from 'vscode';
import { activate as activateWorkstation } from './extension';
import { createProjectRuntime } from './workflow-runtime-node';
import { activateProjectAccount, studioAuthChannel } from './workflow-auth';
import { nodeDeviceIdentity } from '../../../../shared/server-auth/node';
import { withUserModelWriteLock } from './user-models-node';
import { activateNodeRuntime } from './node-runtime-host';
import { prepareInternalLayer } from './internal-layer';
import { remoteAccessHandler, usingStudioWeb } from './remote-access-node';
import { LocalAccountSessions } from './account-sessions-node';
import { NodeAccountWorkspace } from './account-workspace-data-node';
import { registerDesktopLibraryPreview } from './desktop-library-preview';
import { DEFAULT_STEAMHARNESS_SERVER_URL } from './workflow-auth-client';
import { registerStoreImport } from './store-import-node';
import { registerStoreExtensions } from './store-extensions-node';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const enhanced = await prepareInternalLayer();
  const platform = true;
  const storage = context.globalStorageUri;
  const desktopSessions = platform && vscode.env.uiKind === vscode.UIKind.Desktop && !vscode.env.remoteName
    && storage && (storage.scheme === 'file' || storage.scheme === 'vscode-userdata') && isAbsolute(storage.fsPath)
    ? new LocalAccountSessions(join(localDataHome(), 'studio', 'desktop-auth')) : undefined;
  if (desktopSessions) context.subscriptions.push(desktopSessions);
  if (vscode.env.uiKind === vscode.UIKind.Desktop && !vscode.env.remoteName && await vscode.commands.executeCommand('studio.internalIsLaunchpad').then(v => v === true, () => false)) {
    registerDesktopLibraryPreview(context, studioAuthChannel, platform, process.env.STEAMHARNESS_STUDIO_INTERNAL_SERVER_URL || DEFAULT_STEAMHARNESS_SERVER_URL, desktopSessions);
  }
  await activateNodeRuntime(context);
  const account = await activateProjectAccount(context, run => withUserModelWriteLock(context.globalStorageUri.fsPath, run), platform,
    platform ? process.env.STEAMHARNESS_STUDIO_INTERNAL_SERVER_URL : undefined, value => createHash('sha256').update(value).digest('hex'), remoteAccessHandler(), desktopSessions,
    !vscode.env.remoteName && vscode.env.uiKind === vscode.UIKind.Desktop || usingStudioWeb() ? owner => new NodeAccountWorkspace(owner) : undefined,
    desktopSessions ? server=>nodeDeviceIdentity(join(localDataHome(),'studio','device-identities'),server,'studio',studioAuthChannel) : undefined);
  registerStoreExtensions(context, () => account.getState().serverUrl || process.env.STEAMHARNESS_STUDIO_INTERNAL_SERVER_URL || DEFAULT_STEAMHARNESS_SERVER_URL);
  const runtime = createProjectRuntime(context, account);
  return activateWorkstation(context, runtime, account, enhanced || vscode.env.remoteName ? undefined :
    output => registerStoreImport(context, runtime, account, output));
}
