import type { WebAppProvider } from "../web-app-types.ts";
import type { AccountSectionProvider } from "../account-section-types.ts";
import type { StartRecommendationsProvider } from "../start-page-recommendations-types.ts";
import type { FolderBotWorkspace, HostedSidebarProject, SidebarProjectEntry } from "../project-sidebar-types.ts";
import type { UserModelCatalogProvider } from "../user-model-catalog-types.ts";

export type Thenable<T> = PromiseLike<T>;

export interface VscodeDisposable {
  dispose(): unknown;
}

export interface VscodeUri {
  fsPath: string;
  path: string;
  scheme: string;
  toString(): string;
}

export interface VscodeThemeIcon {
  readonly id: string;
}

export interface VscodeWebview {
  html: string;
  options: Record<string, unknown>;
  postMessage(message: unknown): Thenable<boolean>;
  onDidReceiveMessage(listener: (message: unknown) => void): VscodeDisposable;
  asWebviewUri(localResource: VscodeUri): VscodeUri;
  cspSource: string;
}

export interface VscodeWebviewPanel {
  iconPath?: VscodeThemeIcon | VscodeUri;
  title: string;
  viewColumn?: number;
  webview: VscodeWebview;
  reveal(viewColumn?: number, preserveFocus?: boolean): void;
  onDidDispose(listener: () => unknown): VscodeDisposable;
  dispose(): unknown;
}

export interface VscodeTabGroup {
  readonly viewColumn: number;
  readonly tabs: readonly unknown[];
}

export interface VscodeWebviewView {
  readonly webview: VscodeWebview;
  readonly visible: boolean;
  onDidDispose(listener: () => void): VscodeDisposable;
  onDidChangeVisibility(listener: () => void): VscodeDisposable;
}

export interface VscodeStatusBarItem {
  text: string;
  tooltip: string | VscodeThemeIcon;
  command: string;
  show(): unknown;
  hide(): unknown;
  dispose(): unknown;
}

export interface VscodeInputBoxOptions {
  title?: string;
  prompt?: string;
  value?: string;
  ignoreFocusOut?: boolean;
  validateInput?(value: string): string | undefined;
}

export interface VscodeQuickPickItem {
  label: string;
  description?: string;
  detail?: string;
  iconPath?: VscodeUri | VscodeThemeIcon;
}

export interface VscodeOpenDialogOptions {
  canSelectFiles?: boolean;
  canSelectFolders?: boolean;
  canSelectMany?: boolean;
  openLabel?: string;
  title?: string;
  filters?: Record<string, string[]>;
}

export interface VscodeLike {
  commands: {
    registerCommand(command: string, callback: (...args: unknown[]) => unknown): VscodeDisposable;
    executeCommand<T = unknown>(command: string, ...args: unknown[]): Thenable<T>;
  };
  window: {
    readonly state?: { readonly focused: boolean };
    tabGroups?: { readonly all: readonly VscodeTabGroup[]; close(group: VscodeTabGroup): Thenable<boolean> };
    registerWebviewViewProvider?(id: string, provider: {
      resolveWebviewView(view: VscodeWebviewView, context: unknown, token: { readonly isCancellationRequested: boolean }): void;
    }, options?: { webviewOptions?: { retainContextWhenHidden?: boolean } }): VscodeDisposable;
    onDidChangeWindowState?(listener: (state: { focused: boolean }) => void): VscodeDisposable;
    createWebviewPanel(
      viewType: string,
      title: string,
      showOptions: number | { viewColumn: number; preserveFocus?: boolean },
      options?: Record<string, unknown>,
    ): VscodeWebviewPanel;
    createStatusBarItem(alignment?: number, priority?: number): VscodeStatusBarItem;
    withProgress?<T>(options: { location: number; title: string }, task: () => Promise<T>): Thenable<T>;
    showInformationMessage(message: string, ...items: string[]): Thenable<string | undefined>;
    showWarningMessage(message: string, ...items: string[]): Thenable<string | undefined>;
    showWarningMessage(message: string, options: { modal: true; detail?: string }, ...items: string[]): Thenable<string | undefined>;
    showQuickPick?<T extends VscodeQuickPickItem>(items: readonly T[], options: { title: string; matchOnDetail?: boolean }): Thenable<T | undefined>;
    showInputBox(options?: VscodeInputBoxOptions): Thenable<string | undefined>;
    showOpenDialog(options?: VscodeOpenDialogOptions): Thenable<VscodeUri[] | undefined>;
    showSaveDialog?(options: { title: string; defaultUri?: VscodeUri; filters: Record<string, string[]> }): Thenable<VscodeUri | undefined>;
  };
  workspace: {
    workspaceFile?: VscodeUri;
    textDocuments?: readonly { uri: VscodeUri; isDirty: boolean }[];
    isTrusted?: boolean;
    onDidChangeWorkspaceFolders?(listener: () => void): VscodeDisposable;
    onDidGrantWorkspaceTrust?(listener: () => void): VscodeDisposable;
    onDidChangeTextDocument?(listener: (event: { document: { uri: VscodeUri } }) => void): VscodeDisposable;
    onDidCloseTextDocument?(listener: (document: { uri: VscodeUri }) => void): VscodeDisposable;
    createFileSystemWatcher?(glob: string): VscodeDisposable & {
      onDidCreate(listener: (uri: VscodeUri) => void): VscodeDisposable;
      onDidChange(listener: (uri: VscodeUri) => void): VscodeDisposable;
      onDidDelete(listener: (uri: VscodeUri) => void): VscodeDisposable;
    };
    getConfiguration?(): { inspect<T>(setting: string): { globalValue?: T; defaultValue?: T } | undefined };
    workspaceFolders?: readonly { uri: VscodeUri; name: string; index: number }[];
    fs: {
      readFile(uri: VscodeUri): Thenable<Uint8Array>;
    };
  };
  env: { language: string; uiKind?: number; clipboard?: { writeText(text: string): Thenable<void> }; openExternal(uri: VscodeUri): Thenable<boolean> };
  openFolder(uri: VscodeUri, options?: { forceNewWindow?: boolean }): Thenable<unknown>;
  Uri: {
    parse(value: string): VscodeUri;
    file(path: string): VscodeUri;
    joinPath(base: VscodeUri, ...pathSegments: string[]): VscodeUri;
  };
  ViewColumn: { Active: number; [key: string]: number };
  StatusBarAlignment: { Left: number; Right: number; [key: string]: number };
  ThemeIcon: new (id: string) => VscodeThemeIcon;
}

export interface VscodeSecretStore {
  get(key: string): Thenable<string | undefined>;
  store(key: string, value: string): Thenable<void>;
  delete(key: string): Thenable<void>;
}

export interface InternalLayerContext {
  secrets: VscodeSecretStore;
  extensionUri?: VscodeUri;
  globalStorageUri?: VscodeUri;
  globalState?: { get<T>(key: string): T | undefined; update(key: string, value: unknown): Thenable<void> };
  subscriptions: VscodeDisposable[];
}

export interface ProjectConnection {
  serverUrl: string;
  accessToken: string;
}

export interface InternalAccount {
  loginDevice?: (issuer:string)=>Promise<import('../../../../../shared/server-auth/index.ts').DeviceIdentity>;
  connect?: () => Promise<ProjectConnection | undefined>;
  getState?: () => { serverUrl: string; status?: 'signed-out' | 'checking' | 'authenticated' | 'expired' | 'error' };
  getAccountScopeKey?: () => string | undefined;

  workspace?: () => {
    owner: string;
  } | undefined;
  waitForWorkspaceAccount?: () => Promise<unknown> | undefined;
  getConnection?: () => ProjectConnection | undefined;
  getAiConnection?: () => ProjectConnection | undefined;
  getUserAgentModels?: () => readonly { id?: string; source: 'system' | 'third-party' }[];
  authorizeBackgroundModels?: (project: LocalProject, signal: AbortSignal, interactive: boolean) => Promise<boolean>;
  open?: () => unknown;
  onDidChange?: (listener: () => void) => VscodeDisposable;
  registerSectionProvider?: (provider: AccountSectionProvider) => VscodeDisposable;
  registerModelCatalogProvider?: (provider: UserModelCatalogProvider) => VscodeDisposable;
}

export interface InternalOutputChannel {
  appendLine(line: string): void;
}

export interface SidebarProjectSource {
  title: string;
  workspace?(): FolderBotWorkspace | undefined;
  check(): Promise<void>;
  load(signal: AbortSignal): Promise<LocalProject & { uri: string; requiresLogin: boolean }>;
  onDidChange?(listener: () => void): VscodeDisposable;
}

export interface WorkspaceSidebarProject extends SidebarProjectSource {
  id: string;
  type: SidebarProjectEntry['type'];
}

export interface BackgroundBotCredentialAccess {
  signal: AbortSignal;
  turnSignal(conversationId: string, requestId: string): AbortSignal | undefined;
}

interface ProjectDeclarationCard {
  icon: string;
  iconColor?: string;
  iconBackgroundColor: string;
}

export interface StudioProjectDeclaration {
  name: string;
  description?: string;
  entries: { entryId: string; projectCard?: ProjectDeclarationCard }[];
  defaultEntry: string;
  projectCard?: ProjectDeclarationCard;
}

export interface InternalLayerHost {
  remoteProjects?: import('../remote-project-api.mts').RemoteProjectClient;
  projects?: {
    readProjectDeclaration?(directory: string): Promise<StudioProjectDeclaration>;
    reidentifyInstalledProject?(directory: string, id: string, metadata: Record<string, unknown>): Promise<void>;
    listStoreInstallations?(entryId: string): string[];
    packProject?(directory: string, output: string, signal: AbortSignal): Promise<void>;
    prepareDownloadedProject?(project: { directory: string; id: string; version: string }, signal: AbortSignal, log: (message: string) => void): Promise<void>;
    localAssistantDirectory?(): Promise<string>;
    readSidebarEntries?(directory: string): Promise<SidebarProjectEntry[]>;
    avatar?(uri: string): Promise<string | undefined>;
    libraryIdentity?(uri: string): Promise<{ avatarUrl?: string; accentColor?: string }>;
    recentFolderUris?(): string[];
    inspect(paths:string[],options:{signal:AbortSignal}):Promise<{projects:LocalProject[]}>;
    start(project:LocalProject & {uri:string},surface:'editor',signal:AbortSignal,options?: { background?: boolean; backgroundBotCredentials?: BackgroundBotCredentialAccess }):Promise<{
      ready?: { projectAuthorizationProtocolVersion?: number };
      hostTurn?(entryId:string,input:Record<string,unknown>):Promise<unknown>;
      connectPlatform?(purpose:'ai',entryId:string,interactive:false):Promise<void>;
      onExit(callback:()=>void):VscodeDisposable; close():Promise<void>;
    }>;
  };
  context: InternalLayerContext;
  vscode: VscodeLike;
  output: InternalOutputChannel;
  account?: InternalAccount;
  webApps?: { registerProvider(provider: WebAppProvider): VscodeDisposable };
  startPage?: { registerRecommendationsProvider(provider: StartRecommendationsProvider): VscodeDisposable };
  sidebar?: {
    overrideAssistant?(project: SidebarProjectSource, options?: { exclusive?: boolean }): void;
    setWorkspaceProjects?(projects: readonly WorkspaceSidebarProject[]): Promise<void>;
    registerHosted(project: HostedSidebarProject): VscodeDisposable;
    prepareHostedInLaunchpad(id: string, signal: AbortSignal): Promise<unknown>;
    showHostedInLaunchpad(id: string, requestId: string, signal: AbortSignal, target: { id: string; route: string; title?: string; titlebarOverlay?: boolean }): Promise<void>;
  };
}

export interface LocalProject {
  agentModelPolicy?: { allowThirdParty?: boolean };
  id:string; name:string; aggregateName:string; entryId:string; defaultEntry:string; folderPath:string; projectType:string;
  entries:{entryId:string;type:string;folderContext?:boolean}[]; fields:unknown[]; conversation?:{attachments?:{images?:boolean}};
  runtime?: { folderBotProfileVersion?: number };
  folderBot?: { id: string; directory: string; background: boolean; permissionCeiling?: 'read-only' | 'workspace' | 'auto'; profileRecord?: string };
}
