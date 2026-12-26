import { registerWebAppProvider } from "./web-app-providers";
import * as vscode from 'vscode';
import type { AccountSectionProvider } from './account-section-types';
import type { UserModelCatalogProvider } from './user-model-types';
import { registerStartRecommendationsProvider } from './start-page-recommendations';
import type { ProjectSidebar } from './project-sidebar';
import type { ReadFolderBotIdentity } from './project-sidebar-types';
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
  libraryIdentity: ReadFolderBotIdentity;
  recentFolderUris(): string[];
  listStoreInstallations(entryId: string): string[];
};
type LayerSidebar = Pick<ProjectSidebar, 'registerHosted' | 'prepareHostedInLaunchpad' | 'showHostedInLaunchpad' | 'overrideAssistant' | 'setWorkspaceProjects'>;

export async function activateStudioServices(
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
}
