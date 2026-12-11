import * as vscode from 'vscode';
import { serviceChannelFromServerUrl } from '../../../../shared/service-urls/index';
import { hostedStoreOrigin } from './hosted-services';
import { readProjectHistory } from './project-history';
import { createStoreInstaller } from './store-install.mjs';
import { storeVersionHandler } from './store-import.mjs';
import type { AccountController } from './workflow-auth';
import type { Launcher } from './workflow-cli-types';

export function registerStoreImport(context: vscode.ExtensionContext, launcher: Launcher, account: AccountController, output: vscode.OutputChannel): void {
  const install = createStoreInstaller<vscode.Uri>({
    account, vscode, output,
    projects: {
      prepareDownloadedProject: launcher.prepareDownloadedProject,
      reidentifyInstalledProject: launcher.reidentifyInstalledProject,
      listStoreInstallations: entryId => readProjectHistory(context).imported
        .filter(item => item.storeRelease?.entryId === entryId && item.uri.startsWith('file:'))
        .map(item => vscode.Uri.parse(item.uri).fsPath),
    },
  });
  const importVersion = storeVersionHandler({
    currentStore: () => {
      const server = account.getConnection()?.serverUrl ?? account.getState().serverUrl;
      return serviceChannelFromServerUrl(server) === 'dev' ? 'http://localhost:7129' : hostedStoreOrigin;
    },
    signedIn: () => Boolean(account.getConnection()),
    signIn: () => vscode.commands.executeCommand('studio.launchpadSignIn'),
    importVersion: install.importVersion,
    warn: message => vscode.window.showWarningMessage(message),
    language: vscode.env.language,
  });
  context.subscriptions.push(install,
    vscode.commands.registerCommand('studio.internalControlProjectTransfer', install.control),
    vscode.commands.registerCommand('studio.internalImportStoreVersion', importVersion));
}
