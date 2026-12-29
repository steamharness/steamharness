import type { AssistantWorkspaceFolder, Project } from './workflow-types';
import type { StudioUserSettings } from './user-settings';
import type { Connection } from './workflow-auth-client';
import type { CreatedProject, ProjectCreationInput, StartTemplate } from './start-page-types';
import type { ProjectType } from './projects';
import type { DownloadedServerProject, ProjectTransferProgress, UploadRevisions, UpdatedServerProject } from './steamharness-server-projects';
import type { WebAppFailureReason } from './web-app-errors';
import type { TraceModelRequestTarget } from './workflow-trace-types';
import type { OpenHostedSidebar, SidebarProjectEntry } from './project-sidebar-types';
import type { ProjectUsageSnapshot } from './project-usage-types';

export interface WebReady {
  type: 'ready'; protocolVersion: number; hostProtocolVersion: number; url: string;
  assistantProtocolVersion?: number;
  studioBotChatsVersion?: number;
  studioBotGitVersion?: number;
  studioProjectWorkbenchVersion?: number;
  studioKanbanLaunchVersion?: number;
  studioProjectWorkbenchNewRun?: boolean;
  installedCliVersion?: string;
  studioNotificationProtocolVersion?: number;
  studioDetachProtocolVersion?: number;
  localStorageVersion?: number;
  accountProtocolVersion?: number;
  webAppProtocolVersion?: number;
  studioPreviewProtocolVersion?: number;
  webAppConfigurationProtocolVersion?: number;
  webAppLoginProtocolVersion?: number;
  webAppConfigurations?: Record<string, import('./web-app-types').WebAppRequest['configuration']>;
  systemAiConnectionProtocolVersion?: number;
  projectAppearanceProtocolVersion?: number;
  restrictedConfigurationEntries?: string[];
  entriesProtocolVersion: number;
  traceProtocolVersion?: number;
  traceModelRequestProtocolVersion?: number;
  hostConversationProtocolVersion?: number;
  projectCallProtocolVersion?: number;
  folderBotProtocolVersion?: number;
  botArtifactProtocolVersion?: number;
  botMemoryProtocolVersion?: number;
  botCredentialProtocolVersion?: number;
  botCredentialCaptureReceiptVersion?: number;
  botCredentialPreviewVersion?: number;
  workflowScheduleProtocolVersion?: number;
  studioRuntimeRefreshVersion?: number;
  folderBotProfileVersion?: number;
  userSettingsProtocolVersion?: number;
  projectAuthorizationProtocolVersion?: number;
  project: Pick<Project, 'id' | 'name' | 'entries' | 'defaultEntry'>;
  runtime?: { harnessVersion: string; harnessPath: string };
}
export interface WebSessionExit { code: number | null; signal: NodeJS.Signals | null; stderr: string }
export interface BackgroundBotCredentialAccess {
  signal: AbortSignal;
  turnSignal(conversationId: string, requestId: string): AbortSignal | undefined;
}
export interface WebSession {
  ready: WebReady;
  closed: Promise<void>;
  retired?: Promise<void>;
  workflowScheduleKey?: string;
  botCredentialPreviewKey?: string;
  close(): Promise<void>;
  updateAuth(connection?: Connection, ai?: Connection): void;
  focus?(): void;
  connectPlatform?(purpose: 'project' | 'ai' | 'web-app', entryId: string, interactive?: boolean): Promise<void>;
  connectWebApp?(entryId?: string, connection?: Connection, options?: { interactive?: boolean; serverUrl?: string }): Promise<void>;
  onWebAppLogin?(callback: (entryId: string, isCurrent: () => boolean) => void): { dispose(): void };
  updateUserSettings(settings: StudioUserSettings): void;
  updateResourceProjects(projects: string[]): void;
  readModelRequest?(entryId: string, target: TraceModelRequestTarget): Promise<unknown>;
  gitCommand?(entryId: string, input: import('../../../../cli/src/web/bot-git-types').GitCommand): Promise<unknown>;
  hostTurn?(entryId: string, input: Record<string, unknown>): Promise<unknown>;
  dispatchProject?: import('@steamharness/project-manifest').ProjectEndpoint;
  retryWebApps?(): Promise<void>;
  onWebAppError?(callback: (reason: WebAppFailureReason, isCurrent: () => boolean) => void): { dispose(): void };
  reconnect?(): Promise<boolean>;
  onReconnect?(callback: () => void): { dispose(): void };
  onExit(callback: (exit?: WebSessionExit) => void): { dispose(): void };
}
export interface Launcher {
  available: boolean;
  workflowWorkbench?: Launcher['botChats'];
  kanbanWorkbench?: Launcher['botChats'];
  botChats?: {
    search?(owner: unknown, query: unknown): Promise<unknown>;
    list(owner: unknown, targets: import('./bot-management-target').TargetInput[], protectedIds?: string[]): Promise<unknown>;
    resolve(input: import('./bot-management-target').TargetInput & { owner: string | null }, inspect: Launcher['inspect'], signal: AbortSignal): Promise<{ project: Project; check(): Promise<boolean> } | undefined>;
  };
  runtimeDependencies?: {
    bundleDirectory?: string;
    inspect(candidate: import('./project-runtime-dependencies-node').RuntimeDependencyCandidate, signal: AbortSignal): Promise<import('./project-runtime-dependencies-node').RuntimeDependencyInspection | undefined>;
    replace(candidate: import('./project-runtime-dependencies-node').RuntimeDependencyCandidate, revision: string, signal: AbortSignal,
      beforeReplace: (directory: string) => Promise<void>, log: (message: string) => void): Promise<string>;
  };
  downloadDirectory?: string;
  projectCreationDirectory?: string;
  templates?(): Promise<StartTemplate[]>;
  validateProjectCreation?(input: ProjectCreationInput): Promise<void>;
  createProject?(input: ProjectCreationInput, signal?: AbortSignal): Promise<CreatedProject>;
  openProjectSchedules?(project: Project, openRun: (id: string, liveUrl?: string) => Promise<void>): Promise<void>;
  requestServerProjectId?(directory: string, source: string, groupId: string | undefined, connection: Connection, signal: AbortSignal, assertCurrent: () => void, mode?: 'register' | 'independent'): Promise<string>;
  installDependencies?(directory: string, signal: AbortSignal, log: (message: string) => void): Promise<void>;
  readProjectDeclaration?(directory: string): Promise<{ name: string; entries: unknown[]; defaultEntry: string }>;
  reidentifyInstalledProject?(directory: string, id: string, metadata: Record<string, unknown>): Promise<void>;
  packProject?(directory: string, output: string, signal: AbortSignal): Promise<void>;
  prepareDownloadedProject?(project: { directory: string; id: string; version: string }, signal: AbortSignal, log: (message: string) => void): Promise<void>;
  installDownloadedDependencies?(directory: string, signal: AbortSignal, log: (message: string) => void): Promise<void>;
  hasProjectDependencies?(directory: string): Promise<boolean>;
  prepareProjectTemplate?(directory: string, signal: AbortSignal): Promise<boolean>;
  prepareDistribution?(project: Project, snapshot: boolean, signal: AbortSignal, progress: (message: string) => void): Promise<{ directory: string; mode: 'source' | 'release'; entries?: string[] }>;
  uploadProject?(project: Project, releaseLog: string, signal: AbortSignal, progress: (value: ProjectTransferProgress) => void, publicationRevisions?: UploadRevisions): Promise<void>;
  downloadProject?(projectId: string, version: string, signal: AbortSignal, progress: (value: ProjectTransferProgress) => void): Promise<DownloadedServerProject[]>;
  upgradeProject?(project: Project, version: string, signal: AbortSignal, progress: (value: ProjectTransferProgress) => void,
    beforeReplace: () => Promise<void>, afterReplace: (projects: DownloadedServerProject[]) => Promise<void>): Promise<UpdatedServerProject>;
  nodeRuntime?(): Promise<{ nodePath: string; env: Record<string, string | null | undefined>; electron: boolean }>;
  analyzeProjectType?(sources: Array<{ name: string; text: string }>): Promise<ProjectType | undefined>;
  inspect(paths: string[], options?: { validationDetails?: boolean; signal?: AbortSignal }): Promise<{ projects: Omit<Project, 'uri'>[]; errors: string[] }>;
  readLocalProjectId?(directory: string): Promise<string>;
  readSidebarEntries?(directory: string): Promise<SidebarProjectEntry[]>;
  readLibraryActivity?(projects: unknown): Promise<string[]>;
  openBotCredentials?(target: unknown, owner: unknown, outlet?: string): Promise<void | 'untrusted' | 'busy' | 'storage'>;
  openWebProjectCredentials?(project: Project, signal: AbortSignal): Promise<void>;
  readProjectUsage?(input: unknown): Promise<ProjectUsageSnapshot | undefined> | undefined;
  readProjectRuntimeDependencies?(uri: unknown, projectId: unknown, managed: unknown): Promise<readonly import('@steamharness/project-info/details').ProjectRuntimeDependency[] | undefined>;
  openHostedSidebar?: OpenHostedSidebar;
  previewWeb?: (url: string, kind: 'project' | 'hosted', credentialKey?: string) => Promise<{ url: URL; mount: string; dispose(): Promise<void> }>;
  inspectAssistant(target: AssistantWorkspaceFolder | undefined, folders: AssistantWorkspaceFolder[], signal?: AbortSignal, origin?: 'workbench'): Promise<{ projects: Project[]; errors: string[] }>;
  recheckWorkbenchAssistants?(): void;
  localAssistantDirectory?(): Promise<string>;
  listBuiltinProjectDirectories?(): Promise<{ directories: string[]; pending?: boolean }>;
  isBuiltinProjectDirectory?(directory: string): boolean;
  inspectAnalysis?(): Promise<Project>;
  updateAnalysisProjects?(projects: Project[]): void;
  holdProjectReplacement?(directory: string, signal: AbortSignal, scope: import('./workflow-process-ipc').ProjectReplacementScope): Promise<{ dispose(): void }>;
  start(project: Project, surface: 'editor' | 'assistant', signal?: AbortSignal, options?: {
    resourceProjects?: string[]; embedded?: boolean; background?: boolean; backgroundBotCredentials?: BackgroundBotCredentialAccess;
    watchForeground?: (update: (active: boolean) => void) => { dispose(): void };
  }): Promise<WebSession>;
  startLegacyLocalFrame?(origin: URL, options: { hideAccount: boolean; projectAppearance: boolean; botChat?: boolean; workflowWorkbench?: boolean; kanban?: Project }): Promise<{ port: number; setBoardRunning?(running: boolean): void; dispose(): void }>;
  cliEntry(projectDir: string): Promise<string>;
  dispose(): void;
}
