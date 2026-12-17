import { parseStoreShareLink } from "../../../../../shared/service-urls/store-share.ts";
import { createStoreInstaller, StoreDownloadError } from "./store-install.ts";
import { storeVersionHandler } from '../store-import.mts';
import { selectedStoreServer, storeUrl } from "./store.ts";
import type { InternalLayerHost } from "./vscode-types.ts";

import { registerStoreProjectUpdates } from '../store-project-updates.mts';
import { registerStoreView } from '../store-view-node.mts';

export function registerLaunchpadStore(host: Pick<InternalLayerHost, "context" | "vscode" | "account" | "projects"> & Partial<Pick<InternalLayerHost, "output">>) {
  const { context, vscode, account } = host;
  const install = createStoreInstaller(host);
  context.subscriptions.push(install, vscode.commands.registerCommand('studio.internalControlProjectTransfer', install.control));
  context.subscriptions.push(...registerStoreProjectUpdates({
    getServer: () => selectedStoreServer(account),
    directory: target => {
      if (vscode.workspace.isTrusted === false) return;
      const requested = target && typeof target === 'object' && 'uri' in target ? target.uri : undefined;
      if (typeof requested !== 'string') return;
      const uri = vscode.Uri.parse(requested);
      return uri.scheme === 'file' ? uri.fsPath : undefined;
    },
    signedIn: () => Boolean(account?.getConnection?.()),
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
  context.subscriptions.push(vscode.commands.registerCommand("studio.importProjectFromLink", async (link) => {
    const zh = vscode.env.language.toLowerCase().startsWith("zh");
    const value = typeof link === 'string' ? link : await vscode.window.showInputBox?.({ prompt: zh ? '粘贴 Store 版本链接' : 'Paste a Store release link' });
    if (!value) return;
    const parsed = parseStoreShareLink(value);
    if (!parsed) { void vscode.window.showWarningMessage(zh ? '请输入有效的 Store 版本链接。' : 'Enter a valid Store release link.'); return; }
    await vscode.commands.executeCommand('studio.internalImportStoreVersion', parsed.entryId, parsed.version, parsed.origin);
  }));
  context.subscriptions.push(vscode.commands.registerCommand("studio.internalImportStoreVersion", storeVersionHandler({
    currentStore: () => new URL(storeUrl({ serverUrl: selectedStoreServer(account), configuredUrl: process.env.STEAMHARNESS_STUDIO_INTERNAL_STORE_URL })).origin,
    signedIn: () => Boolean(account?.getConnection?.()), signIn: () => vscode.commands.executeCommand("studio.launchpadSignIn"),
    importVersion: install.importVersion, warn: message => vscode.window.showWarningMessage(message), language: vscode.env.language,
  })));
  registerStoreView({
    context, vscode, account, install,
    getServer: () => selectedStoreServer(account),
    storeUrl: (serverUrl, surface, publish) => storeUrl({
      serverUrl, configuredUrl: process.env.STEAMHARNESS_STUDIO_INTERNAL_STORE_URL, surface, publish,
    }),
    openExternal: url => vscode.env.openExternal(vscode.Uri.parse(url)),
  });
  return install;
}
