import { registerWebAppProvider } from "./web-app-providers";
import * as vscode from 'vscode';
import type { AccountSectionProvider } from './account-section-types';
import type { UserModelCatalogProvider } from './user-model-types';
import { registerStartRecommendationsProvider } from './start-page-recommendations';
import type { ProjectSidebar } from './project-sidebar';
import type { Launcher } from './workflow-cli-types';
import type { RemoteProjectClient } from './remote-project-api.mjs';

interface LayerAccount {
  getState?: () => { serverUrl: string };
  getAccountScopeKey?: () => string | undefined;
  workspace?: () => { owner: string } | undefined;
  waitForWorkspaceAccount?: () => Promise<unknown> | undefined;
  getAiConnection?: () => { serverUrl: string; accessToken: string } | undefined;
  getConnection?: () => { serverUrl: string; accessToken: string } | undefined;
  onDidChange?: (listener: () => unknown) => vscode.Disposable;
  registerSectionProvider?: (provider: AccountSectionProvider) => vscode.Disposable;
  registerModelCatalogProvider?: (provider: UserModelCatalogProvider) => vscode.Disposable;
}

type LayerProjects = Pick<Launcher, 'inspect' | 'start' | 'readProjectDeclaration' | 'reidentifyInstalledProject' | 'packProject' | 'prepareDownloadedProject' | 'localAssistantDirectory' | 'readSidebarEntries'> & {
  avatar(uri: string): Promise<string | undefined>;
  libraryIdentity(uri: string): Promise<{ avatarUrl?: string; accentColor?: string }>;
  recentFolderUris(): string[];
  listStoreInstallations(entryId: string): string[];
};
type LayerSidebar = Pick<ProjectSidebar, 'registerHosted' | 'prepareHostedInLaunchpad' | 'showHostedInLaunchpad' | 'overrideAssistant' | 'setWorkspaceProjects'>;

interface InternalLayer {
  platform?: boolean;
  prepare?: () => Promise<void> | void;
  activate?: (options: {
    context: vscode.ExtensionContext;
    vscode: typeof import('vscode');
    output: vscode.OutputChannel;
    projects?: LayerProjects;
    account?: LayerAccount;
    webApps: { registerProvider: typeof registerWebAppProvider };
    startPage: { registerRecommendationsProvider: typeof registerStartRecommendationsProvider };
    sidebar: LayerSidebar;
    remoteProjects?: RemoteProjectClient;
  }) => Promise<void> | void;
}

let loaded: { specifier: string; promise: Promise<InternalLayer> } | undefined;

async function loadInternalLayer(): Promise<InternalLayer | undefined> {
  const processValue = Reflect.get(globalThis, 'process') as { env?: Record<string, string | undefined> } | undefined;
  const env = processValue?.env;
  if (env?.STEAMHARNESS_STUDIO_INTERNAL !== '1' || !env.STEAMHARNESS_STUDIO_INTERNAL_MODULE) return;
  const specifier = env.STEAMHARNESS_STUDIO_INTERNAL_MODULE;
  if (loaded?.specifier === specifier) return loaded.promise;
  const loader = Function('specifier', 'return import(specifier);') as (specifier: string) => Promise<InternalLayer>;
  const promise = loader(specifier);
  loaded = { specifier, promise };
  void promise.catch(() => { if (loaded?.promise === promise) loaded = undefined; });
  return promise;
}

/** Prepare optional host defaults before any project runtime is resolved. */
export async function prepareInternalLayer(): Promise<boolean> {
  const layer = await loadInternalLayer();
  await layer?.prepare?.();
  return layer?.platform === true;
}

/**
 * The public Studio has no internal AI implementation. A private launcher may
 * inject an extension layer through an absolute module path at runtime.
 * Keeping this hook inert by default makes the public build independent of the
 * private checkout. Account sections use the host's generic display contract.
 */
export async function activateInternalLayer(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  account: LayerAccount,
  sidebar: LayerSidebar,
  projects?: LayerProjects,
  remoteProjects?: RemoteProjectClient,
  services?: typeof import('./services/activate').activateServices,
): Promise<void> {
  const host = { context, vscode, output, account, sidebar, projects, remoteProjects, webApps: { registerProvider: registerWebAppProvider }, startPage: { registerRecommendationsProvider: registerStartRecommendationsProvider } };
  await services?.(host as unknown as import('./services/vscode-types').InternalLayerHost);
  try {
    const layer = await loadInternalLayer();
    await layer?.activate?.({ context, vscode, output, account, sidebar, projects, remoteProjects, webApps: { registerProvider: registerWebAppProvider }, startPage: { registerRecommendationsProvider: registerStartRecommendationsProvider } });
  } catch (error) {
    output.appendLine(`[internal-layer] ${String(error)}`);
  }
}
