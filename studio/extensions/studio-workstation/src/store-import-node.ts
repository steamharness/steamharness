import * as vscode from 'vscode';
import { serviceChannelFromServerUrl } from '../../../../shared/service-urls/index';
import { hostedStoreOrigin } from './hosted-services';
import { readProjectHistory } from './project-history';
import { createStoreInstaller, StoreDownloadError } from './store-install.mjs';
import { registerStoreProjectUpdates } from './store-project-updates.mts';
import { registerStoreView } from './store-view-node.mts';
import { DEFAULT_STEAMHARNESS_SERVER_URL } from './studio-service-channel';
import { normalizeProjectServerUrl } from './workflow-auth-client';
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
  const getServer = () => normalizeProjectServerUrl(account.getConnection()?.serverUrl ?? account.getState?.()?.serverUrl ?? DEFAULT_STEAMHARNESS_SERVER_URL);
  const storeOrigin = (server: string) => serviceChannelFromServerUrl(server) === 'dev' ? 'http://localhost:7129' : hostedStoreOrigin;
  const openExternal = (url: string) => vscode.env.openExternal(vscode.Uri.parse(url));
  const openStoreInBrowser = () => openExternal(new URL('/', storeOrigin(getServer())).href);
  const importVersion = storeVersionHandler({
    currentStore: () => storeOrigin(getServer()),
    signedIn: () => Boolean(account.getConnection()),
    signIn: () => vscode.commands.executeCommand('studio.launchpadSignIn'),
    importVersion: install.importVersion,
    warn: message => vscode.window.showWarningMessage(message),
    language: vscode.env.language,
  });
  context.subscriptions.push(install,
    vscode.commands.registerCommand('studio.internalControlProjectTransfer', install.control),
    vscode.commands.registerCommand('studio.internalImportStoreVersion', importVersion),
    vscode.commands.registerCommand('studio.openStoreInBrowser', openStoreInBrowser),
    vscode.commands.registerCommand('studio.openStore', async () => {
      if (!await vscode.commands.executeCommand('studio.internalRevealStore').then(value => value, () => false)) await openStoreInBrowser();
    }));
  context.subscriptions.push(...registerStoreProjectUpdates({
    getServer,
    directory: target => {
      if (!vscode.workspace.isTrusted || !target || typeof target !== 'object' || !('uri' in target) || typeof target.uri !== 'string') return;
      const uri = vscode.Uri.parse(target.uri);
      return uri.scheme === 'file' ? uri.fsPath : undefined;
    },
    signedIn: () => Boolean(account.getConnection()),
    signIn: () => vscode.commands.executeCommand('studio.launchpadSignIn'),
    upgrade: install.upgrade,
    publish: (target, status) => {
      const { uri } = target as { uri: string };
      void vscode.commands.executeCommand('studio.internalStoreProjectUpgradeChanged', uri, status).then(undefined, () => undefined);
    },
    warn: error => vscode.window.showWarningMessage(error instanceof StoreDownloadError
      ? error.describe(vscode.env.language.startsWith('zh')) : error instanceof Error ? error.message : String(error)),
    register: (command, handler) => vscode.commands.registerCommand(command, handler),
  }));
  registerStoreView({
    context, vscode, account, install, getServer, openExternal,
    storeUrl: (server, surface, publish) => {
      const url = new URL(publish ? '/publish' : '/', storeOrigin(server));
      if (surface === 'studio') url.searchParams.set('surface', 'studio');
      return url.href;
    },
  });
}
