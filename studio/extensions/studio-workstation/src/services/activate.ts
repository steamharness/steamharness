import { createSystemAiAccountProvider } from './system-ai-account.ts';
import { createUserModelCatalogProvider } from './user-model-catalog.ts';
import { registerStorePublisher } from './store-publish.ts';
import { createStoreCatalog, type StoreControlServices } from './store-control.ts';
import { registerLaunchpadStore } from './store-webview.ts';
import { registerStorePresentation } from './store-presentation.ts';
import { createStoreRecommendationsProvider } from './store-recommendations.ts';
import { registerRemoteProjectIntegrations } from './remote-projects.ts';
import { selectedStoreServer, storeUrl } from './store.ts';
import type { InternalLayerHost } from './vscode-types.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { registerImWebApp, IM_PROJECT_ID } from './im-web-app.ts';
import { registerBuiltInIm, developmentImDirectory } from './im-built-in.ts';
import { registerStudioSocial } from './studio-social.ts';
import { registerFolderBots, reserveUnavailableFolderBot, type FolderBots } from './folder-bots.ts';

type Host = InternalLayerHost;
type Setup = (host: Host) => void | Promise<void>;

// Roll back only registrations made by this service. Retry must not duplicate commands.
export async function initialize(host: Host, name: string, setup: Setup): Promise<void> {
  const { context, vscode } = host;
  const subscriptions: typeof context.subscriptions = [];
  const scoped = Object.create(context, { subscriptions: { value: subscriptions, configurable: true } });
  try {
    await setup({ ...host, context: scoped });
    context.subscriptions.push(...subscriptions);
    subscriptions.length = 0;
    // Services may install listeners later, after a sign-in or a view is opened.
    Object.defineProperty(scoped, 'subscriptions', { value: context.subscriptions });
  } catch (error) {
    for (const item of subscriptions.reverse()) { try { item.dispose(); } catch { /* Continue rollback. */ } }
    host.output.appendLine(`[Studio] ${name}: ${error instanceof Error ? error.name : 'initialization failed'}`);
    const zh = vscode.env.language.startsWith('zh');
    const retry = zh ? '重试' : 'Retry';
    const message = zh ? `无法启动 Studio 服务：${name}。` : `Studio could not start ${name}.`;
    void vscode.window.showWarningMessage(message, retry).then(action => {
      if (action === retry) return initialize(host, name, setup);
    });
  }
}

export async function activateServices(host: Host, store?: StoreControlServices): Promise<void> {
  const { account, vscode } = host;
  const run = (name: string, setup: Setup) => initialize(host, name, setup);
  await run('models', ({ context }) => {
    if (!account?.registerModelCatalogProvider) throw new Error('Missing catalogue host');
    context.subscriptions.push(account.registerModelCatalogProvider(createUserModelCatalogProvider(account, vscode.env.language)));
  });
  await run('system-ai', ({ context }) => {
    if (!account?.registerSectionProvider) throw new Error('Missing settings host');
    context.subscriptions.push(account.registerSectionProvider(createSystemAiAccountProvider(vscode)));
  });
  await run('connections', ({ context }) => {
    for (const [command, purpose] of [['studio.connectProjectConfiguration', 'project'], ['studio.connectSystemAi', 'ai'], ['studio.openHostedWebApp', 'web-app']]) {
      context.subscriptions.push(vscode.commands.registerCommand(command, () => vscode.commands.executeCommand('studio.internalConnectProjectPlatform', purpose)));
    }
  });
  await run('remote-projects', registerRemoteProjectIntegrations);
  await run('store', service => {
    const installer = registerLaunchpadStore(service);
    const open = () => vscode.env.openExternal(vscode.Uri.parse(storeUrl({ serverUrl: selectedStoreServer(account),
      configuredUrl: process.env.STEAMHARNESS_STUDIO_INTERNAL_STORE_URL, surface: 'web' })));
    service.context.subscriptions.push(vscode.commands.registerCommand('studio.openStoreInBrowser', open));
    service.context.subscriptions.push(vscode.commands.registerCommand('studio.openStore', async () => {
      if (!await vscode.commands.executeCommand('studio.internalRevealStore').then(value => value, () => false)) await open();
    }));
    if (store) store.catalog = createStoreCatalog(service, installer);
  });
  await run('store-publish', service => {
    const publish = registerStorePublisher(service);
    if (store) store.publish = publish;
  });
  await run('recommendations', service => {
    const readAvatar = registerStorePresentation(service);
    if (host.startPage) service.context.subscriptions.push(host.startPage.registerRecommendationsProvider(createStoreRecommendationsProvider({
      serverUrl: () => selectedStoreServer(account), language: vscode.env.language, readAvatar,
      open: () => vscode.commands.executeCommand('studio.internalRevealStore'),
    })));
  });
  await run('web-apps', registerImWebApp);
  let folders: FolderBots | undefined;
  let social: ReturnType<typeof registerBuiltInIm>;
  await run('folder-bots', async service => { folders = await registerFolderBots(service, setup => run('folder-bot-commands', setup)); });
  if (!folders) reserveUnavailableFolderBot(host);
  await run('im', service => {
    const { context } = service;
    if (vscode.env.uiKind !== 2 || process.env.STEAMHARNESS_STUDIO_WEB_REGISTRY) {
      context.subscriptions.push(vscode.commands.registerCommand('studio.internalListAdditionalBuiltinProjects', () => {
        const directory = developmentImDirectory() ?? join(context.extensionUri!.fsPath, 'dist', 'builtin-im');
        return directory ? [{ directory, projectId: IM_PROJECT_ID, pending: !existsSync(join(directory, 'steamharness.release.json')) }] : [];
      }));
    }
    social = registerBuiltInIm(service, folders);
    if (vscode.env.uiKind !== 2 && vscode.window.createStatusBarItem) {
      const chat = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 9);
      chat.text = '$(comment-discussion) IM'; chat.tooltip = vscode.env.language.startsWith('zh') ? '查看最近会话' : 'View recent chats';
      chat.command = 'studio.internalRevealChat'; chat.show(); context.subscriptions.push(chat);
    }
  });
  await run('social', service => registerStudioSocial(service, () => social?.()));
}
