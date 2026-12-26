import { ServerAuthClient, studioProtocols, type DeviceStart, type DeviceIdentity } from '../../../../shared/server-auth/index';
import { resolvePrincipalAvatarUrl } from '../../../../shared/avatar-fallback/index';
import { DEFAULT_STEAMHARNESS_SERVER_URL, studioAuthChannel } from './studio-service-channel';
import { t, locale } from './localization';
import { localizationHtml } from './localization-host';
import { webviewContextMenu } from './webview-context-menu';
import * as vscode from 'vscode';
import { registerProjectConnectionStatus } from './workflow-connection-status';
import { AccountSections, type AccountRefresh } from './account-sections';
import type { AccountSectionProvider } from './account-section-types';
import { accountMenuState, accountScopeKey } from './account-menu-state';
import { readStudioRuntimeVersions, settingsState, settingsViewState, updateSetting } from './settings';
import type { SettingsOpenOptions, SettingsState, SettingsStudioUpdate, SettingsTarget, SettingsViewState, StudioProductInfo, StudioRuntimeVersions } from './settings-types';
import type { ProjectSidebar } from './project-sidebar';
import type { DependencyManager } from './project-dependencies';
import { UserModels, USER_MODELS_SECRET, type UserModelStorage } from './user-models';
import { ModelBillingSettings } from './model-billing';
import { ProjectGrants, type GrantStorage } from './project-grants';
import type { BackgroundProject, BackgroundSelection } from './services/background-models';
import type { UserModelCatalogProvider, UserModelWriteLock } from './user-model-types';
import type { RemoteAccessHandler, RemoteAccessAction } from './remote-access-types';
import type { AccountSessions } from './account-sessions-node';
import type { AccountWorkspace } from './account-workspace-data';
import { publicServiceUrls, serviceChannelFromServerUrl } from '../../../../shared/service-urls/index';
import {
  Account, AuthError, ServerClient, normalizeProjectServerUrl,
  type AccountState, type Connection, type LoginSession,
} from './workflow-auth-client';

const SECRET_KEY = `studio.project.account.${studioAuthChannel}`;
const LEGACY_SECRET_KEY = 'studio.project.account';
const PROVIDER_ID = 'studio-steamharness';
const LAUNCHPAD_SETTINGS_VIEW = 'studio.launchpadSettings';
const FOCUS_RECONNECT_INTERVAL_MS = 5_000;
type SettingsSurface = vscode.WebviewPanel | vscode.WebviewView;

export class AccountController implements vscode.Disposable {
  readonly grants?: ProjectGrants;
  authorizeBackgroundModels?: (project: Pick<import('./workflow-types').Project, 'id'|'name'|'folderPath'|'folderBot'> & BackgroundProject,
    signal: AbortSignal, interactive: boolean, selection?: BackgroundSelection) => Promise<boolean>;
  private grantSubject = '';
  private grantOwner() {
    const state = this.account.getState();
    return JSON.stringify([studioAuthChannel,state.serverUrl,state.user?.userId ?? null,this.aiSession?.serverUrl,this.aiSession?.user.userId]);
  }
  private readonly modelChanges = new vscode.EventEmitter<void>();
  readonly onDidChangeUserModels = this.modelChanges.event;
  private readonly userModels: UserModels;
  private userModelsLoad?: Promise<void>;
  private readonly change = new vscode.EventEmitter<AccountState>();
  readonly onDidChange = this.change.event;
  private readonly sessionChange = new vscode.EventEmitter<vscode.AuthenticationProviderAuthenticationSessionsChangeEvent>();
  private previousSession?: vscode.AuthenticationSession;
  private panel?: SettingsSurface;
  private launchpad = false;
  archiveSettings?: (input: Record<string, unknown>) => Promise<unknown>;
  private loginPanel?: vscode.WebviewPanel;
  private loginAction?: { message: string; finish(connection?: Connection): void };
  private loginBusy = false;
  private loginAbort?: AbortController;
  private pendingLogin?: { state?: string; client: ServerAuthClient; started: DeviceStart };
  private viewState: SettingsViewState = { section: 'general', target: 'user' };
  private productInfo?: StudioProductInfo;
  private runtimeVersions?: StudioRuntimeVersions;
  private settingsTimer?: ReturnType<typeof setTimeout>;
  private billingFocusTimer?: ReturnType<typeof setTimeout>;
  private sidebar?: ProjectSidebar;
  private dependencies?: DependencyManager;
  private dependencyEpoch = 0;
  private settingWrites: Promise<void> = Promise.resolve();
  private languagePreference = 'system';
  private languageWrites: Promise<void> = Promise.resolve();
  private readonly account: Account;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly sections = new AccountSections(states => {
    void this.panel?.webview.postMessage({ type: 'account-sections', states });
  });
  private readonly modelBilling = new ModelBillingSettings(state => {
    void this.panel?.webview.postMessage({ type: 'settings-model-billing', state });
  });

  private onlineOpened = false;
  private pendingRestore?: Promise<void>;
  private lastFocusReconnectAt = 0;
  private initialWorkspaceAccount?: Promise<void>;
  private activeWorkspace?: AccountWorkspace;
  private aiSession?: LoginSession;
  private aiLogin?: Promise<Connection | undefined>;
  private aiLoginAbort?: AbortController;
  private aiRestore?: Promise<Connection | undefined>;
  private aiRestoreAbort?: AbortController;
  private aiRestoreFailed = false;
  private aiSecretRevision = 0;
  private pendingLogout?: Promise<void>;
  private readonly lifetime = new AbortController();

  constructor(private readonly context: vscode.ExtensionContext, modelWriteLock?: UserModelWriteLock, readonly platform = false,
    private readonly serverUrl = DEFAULT_STEAMHARNESS_SERVER_URL, private readonly digest?: (value: string) => string,
    private readonly remoteAccess?: RemoteAccessHandler, private readonly sessions: AccountSessions = context.secrets,
    private readonly workspaceFactory?: (owner: string) => AccountWorkspace,
    private readonly nativeDevice?: (server: string) => Promise<DeviceIdentity>, modelStorage: UserModelStorage = context.secrets,
    grantStorage?: GrantStorage) {
    const localModels = modelStorage !== context.secrets;
    this.userModels = new UserModels(modelStorage, kind => {
      if (kind === 'models') this.modelChanges.fire();
      this.publishModels();
    }, modelWriteLock, localModels ? context.secrets : undefined);
    this.account = new Account(this.configuredServer(), {
      get: async () => {
        const current = await this.sessions.get(SECRET_KEY);
        // Never read the previous OS-backed credential during desktop restore.
        if (current !== undefined || this.sessions !== context.secrets) return current || undefined;
        const legacy = await context.secrets.get(LEGACY_SECRET_KEY);
        try { if (legacy && new ServerClient(JSON.parse(legacy).serverUrl).serverUrl === new ServerClient(this.configuredServer()).serverUrl) return legacy; } catch {}
        return undefined;
      },
      store: (value) => this.sessions.store(SECRET_KEY, value),
      delete: () => this.sessions === context.secrets ? this.sessions.store(SECRET_KEY, '') : this.sessions.delete(SECRET_KEY),
    }, () => {
      this.syncPlatformConnection();
      const state = this.getState();
      this.change.fire(state);
      void vscode.commands.executeCommand('setContext', 'studio.authenticated', !!this.account.getSession());
      void vscode.commands.executeCommand('studio.internalUpdateAccountMenuState', this.menuState()).then(undefined, () => undefined);
      void this.panel?.webview.postMessage({ type: 'account', state });
      this.publishLogin();
      const session = this.authenticationSession();
      if (JSON.stringify(session) !== JSON.stringify(this.previousSession)) {
        this.sessionChange.fire({
          added: session && session.id !== this.previousSession?.id ? [session] : [],
          removed: this.previousSession && this.previousSession.id !== session?.id ? [this.previousSession] : [],
          changed: session && session.id === this.previousSession?.id ? [session] : [],
        });
        this.previousSession = session;
      }
    });
    if (digest && grantStorage) {
      this.grants = new ProjectGrants(grantStorage, () => digest(this.grantOwner()), digest, vscode.window, () => this.scheduleSettings(), modelWriteLock);
      this.grantSubject = this.grantOwner();
      this.disposables.push(this.grants);
    }
    this.disposables.push(
      this.change, this.sessionChange, this.modelChanges, this.userModels,
      ...(platform ? [
      vscode.window.registerUriHandler({ handleUri: uri => {
        const pending = this.pendingLogin;
        if (uri.scheme !== studioProtocols[studioAuthChannel] || uri.authority !== 'studio.studio-workstation' || uri.path !== '/auth/callback' || uri.fragment || !pending?.state) return;
        const query = new URLSearchParams(uri.query);
        if (query.size !== 1 || query.get('state') !== pending.state) return;
        this.publishLogin();
      } }),
      registerProjectConnectionStatus(this),
      vscode.authentication.registerAuthenticationProvider(PROVIDER_ID, 'SteamHarness', {
        onDidChangeSessions: this.sessionChange.event,
        getSessions: async (scopes, options) => {
          const session = this.authenticationSession();
          return session && (!options.account || options.account.id === session.account.id) && (!scopes || scopes.every((scope) => scope === 'workflow')) ? [session] : [];
        },
        createSession: async (scopes) => {
          if (scopes.some((scope) => scope !== 'workflow')) { throw new Error('Unsupported Workflow authentication scope.'); }
          await this.connect();
          const existing = this.authenticationSession();
          if (existing) { return existing; }
          this.openLogin();
          return new Promise<vscode.AuthenticationSession>((resolve, reject) => {
            const listeners: vscode.Disposable[] = [];
            const finish = (session?: vscode.AuthenticationSession): void => {
              for (const listener of listeners) { listener.dispose(); }
              if (session) { resolve(session); } else { reject(new Error(t("Sign-in cancelled."))); }
            };
            listeners.push(this.onDidChange(() => {
              const session = this.authenticationSession();
              if (session) { finish(session); }
            }), this.loginPanel!.onDidDispose(() => finish()));
          });
        },
        removeSession: async (sessionId) => {
          this.cancelLogin();
          if (this.authenticationSession()?.id === sessionId) { await this.logout(); }
        },
      }, { supportsMultipleAccounts: false }),
      vscode.commands.registerCommand('studio.openAccount', () => this.open()),
      vscode.commands.registerCommand('studio.launchpadSignIn', async () => {
        if (this.loginBusy || await this.connect() || this.loginBusy) return;
        const { status, user, error } = this.account.getState();
        if (status === 'error' && user) throw new AuthError(error || t('Server Connection Error'));
        this.loginBusy = true;
        const abort = this.loginAbort = new AbortController();
        try { await this.signInWithBrowser(this.configuredServer(), abort.signal); }
        finally { this.loginBusy = false; this.loginAbort = undefined; this.pendingLogin = undefined; this.publishLogin(); }
      }),
      vscode.commands.registerCommand('studio.openLogin', async () => { await this.connect(); this.openLogin(); }),
      vscode.window.registerWebviewPanelSerializer('studio.login', {
        deserializeWebviewPanel: async panel => {
          if (this.loginPanel && this.loginPanel !== panel) { panel.dispose(); this.loginPanel.reveal(); return; }
          this.attachLoginPanel(panel);
        },
      }),
      vscode.commands.registerCommand('studio.refreshAccount', () => this.connect()),
      vscode.commands.registerCommand('studio.validateLogin', () => this.connect()),
      vscode.commands.registerCommand('studio.logout', async () => { await this.connect(); await this.logout(); }),
      vscode.commands.registerCommand('studio.disconnectSystemAi', () => this.disconnectAi()),
      ] : []),
      vscode.commands.registerCommand('studio.internalGetAccountMenuState', () => this.menuState()),
      vscode.commands.registerCommand('studio.internalGetAccountBilling', async (scope: string, refresh?: boolean) => {
        if (!scope || this.billingScope() !== scope) return;
        try {
          const preview = await this.sections.billingPreview(scope, refresh === true);
          if (preview && this.billingScope() === scope) return { ...preview, separateAccount: !!this.getState().billingAccount };
        } catch {
          // Never forward credentials, response bodies or provider error text to the renderer.
          if (this.billingScope() === scope) return { unavailable: true };
        }
      }),
      vscode.commands.registerCommand('studio.openLaunchpadResource', async (resource: string) => {
        const server = this.getState().serverUrl;
        if (resource === 'docs') {
          const { docs } = publicServiceUrls(this.platform ? serviceChannelFromServerUrl(server) ?? studioAuthChannel : studioAuthChannel);
          await vscode.env.openExternal(vscode.Uri.parse(docs));
        } else if (resource === 'github') {
          await vscode.env.openExternal(vscode.Uri.parse('https://github.com/steamharness/steamharness'));
        } else if (resource === 'server' && this.platform) {
          await vscode.env.openExternal(vscode.Uri.parse(normalizeProjectServerUrl(server)));
        }
      }),
      vscode.commands.registerCommand('studio.openSettings', (options?: SettingsOpenOptions) => this.open(settingsViewState(options))),
      vscode.commands.registerCommand('studio.internalUpdateStateChanged', (state: SettingsStudioUpdate) => {
        if (this.panel?.visible) void this.panel.webview.postMessage({ type: 'settings-update', state });
      }),
      vscode.window.registerWebviewPanelSerializer('studio.settings', {
        deserializeWebviewPanel: async (panel, state) => {
          if (this.launchpad) { panel.dispose(); return; }
          if (this.panel && this.panel !== panel) {
            panel.dispose();
            if ('reveal' in this.panel) this.panel.reveal();
            return;
          }
          this.viewState = settingsViewState(state);
          this.attachPanel(panel);
        },
      }),
      this.sessions.onDidChange((event) => {
        if (this.onlineOpened && event.key === SECRET_KEY) { void this.account.restore().catch(() => undefined); }
        if (this.platform && event.key === this.aiKey(this.account.getState().serverUrl)) {
          const revision = ++this.aiSecretRevision;
          if (this.aiSession) void this.reconcileAiSession(event.key, this.aiSession, revision);
        }
      }),
      modelStorage.onDidChange((event) => {
        if (event.key === USER_MODELS_SECRET && this.userModelsLoad) { void this.userModels.reload(); }
      }),
      vscode.workspace.onDidChangeConfiguration(() => this.scheduleSettings()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.scheduleSettings()),
      vscode.extensions.onDidChange(() => this.scheduleSettings()),
    );
    if (vscode.window.onDidChangeWindowState) {
      this.disposables.push(vscode.window.onDidChangeWindowState(state => {
        clearTimeout(this.billingFocusTimer);
        if (!state.focused) {
          this.sections.invalidateBillingPreview();
          return;
        }
        // A browser purchase or preference change can make a listed model usable.
        // Only re-read the visible account/model settings after focus has settled.
        const section = this.viewState.section, panel = this.panel;
        if (panel?.visible && (section === 'models' || section === 'account') && this.getAiConnection()) {
          this.billingFocusTimer = setTimeout(() => {
            if (this.panel === panel && this.viewState.section === section && this.getAiConnection()) this.loadSettingsAi('focus');
          }, 300);
        }
        if (localModels && this.userModelsLoad) void this.userModels.reload();
        if (this.viewState.section === 'notifications' || this.viewState.section === 'project-dependencies') this.scheduleSettings();
        const { status, user } = this.account.getState();
        const now = Date.now();
        if (this.launchpad && !this.pendingRestore && status === 'error' && user && now - this.lastFocusReconnectAt >= FOCUS_RECONNECT_INTERVAL_MS) {
          this.lastFocusReconnectAt = now;
          void this.connect().catch(() => undefined);
        }
      }));
    }
  }

  private configuredServer(): string {
    return this.serverUrl;
  }

  private authenticationSession(): vscode.AuthenticationSession | undefined {
    const session = this.account.getSession();
    if (!session) { return; }
    const avatarUrl = resolvePrincipalAvatarUrl(session.user);
    const account: vscode.AuthenticationSessionAccountInformation & { icon?: vscode.Uri } = {
      id: session.user.userId,
      label: session.user.displayName || session.user.email || session.user.userId,
      icon: avatarUrl ? vscode.Uri.parse(avatarUrl) : undefined,
    };
    return { id: session.apiKeyId, accessToken: session.accessToken, account, scopes: ['workflow'] };
  }

  async initialize(): Promise<void> {
    const [launchpad, productInfo, runtimeVersions] = await Promise.all([
      vscode.commands.executeCommand<boolean>('studio.internalIsLaunchpad').then(value => value === true, () => false),
      vscode.commands.executeCommand<StudioProductInfo>('studio.internalGetProductInfo').then(undefined, () => undefined),
      readStudioRuntimeVersions(),
    ]);
    this.launchpad = launchpad;
    this.productInfo = productInfo;
    this.runtimeVersions = runtimeVersions;
    if (this.launchpad) {
      this.disposables.push(vscode.window.registerWebviewViewProvider(LAUNCHPAD_SETTINGS_VIEW, {
        resolveWebviewView: (view, _context, token) => {
          if (!token.isCancellationRequested) this.attachPanel(view);
        },
      }));
    }
    await vscode.commands.executeCommand('setContext', 'studio.accountAvailable', this.platform);
    await vscode.commands.executeCommand('setContext', 'studio.platformAvailable', this.platform);
    void vscode.commands.executeCommand('studio.internalUpdateAccountMenuState', this.menuState()).then(undefined, () => undefined);
    await this.readLanguagePreference();
    // Rendering the launchpad or signing in does not need third-party model keys.
    if (this.sessions === this.context.secrets) await this.loadUserModels();
    if (this.platform && (this.workspaceFactory || vscode.env.uiKind === vscode.UIKind.Web)) {
      // A local desktop session identifies its on-disk library before the Server responds.
      const localReady = new Promise<void>(resolve => {
        const ready = () => resolve();
        void this.connect(this.usesDesktopSessionFiles ? ready : undefined).then(ready, ready);
      });
      this.initialWorkspaceAccount = localReady.finally(() => {
        this.initialWorkspaceAccount = undefined;
        if (!this.lifetime.signal.aborted) this.change.fire(this.getState());
      });
    }
  }
  private menuState() {
    const workspaceOwner = this.workspace()?.owner;
    return { ...accountMenuState(this.getState(), this.platform, this.digest), workspaceOwner, billingScope: this.billingScope() };
  }
  private billingScope(): string | undefined {
    return this.platform && !this.pendingLogout && this.account.getState().status === 'authenticated'
      ? this.sections.billingScope(this.getAiConnection()) : undefined;
  }
  waitForWorkspaceAccount(): Promise<unknown> | undefined { return this.initialWorkspaceAccount; }
  get sharesWorkspace(): boolean { return !!this.workspaceFactory; }
  get workspaceRestoring(): boolean { return this.sharesWorkspace && !!this.initialWorkspaceAccount; }
  private get usesDesktopSessionFiles(): boolean {
    return vscode.env.uiKind === vscode.UIKind.Desktop && !vscode.env.remoteName && this.sessions !== this.context.secrets;
  }
  workspace(): AccountWorkspace | undefined {
    const identity = (this.usesDesktopSessionFiles || this.account.getSession()) ? this.account.getLocalWorkspaceIdentity() : undefined;
    const owner = identity && accountScopeKey(identity, this.digest);
    if (!this.workspaceFactory) { this.activeWorkspace = undefined; return; }
    if (this.activeWorkspace?.owner !== (owner || 'local')) this.activeWorkspace = this.workspaceFactory(owner || 'local');
    return this.activeWorkspace;
  }
  async connect(onLocalRead?: () => void): Promise<Connection | undefined> {
    if (!this.platform) return undefined;
    const loaded = this.onlineOpened;
    this.onlineOpened = true;
    this.pendingRestore ??= (loaded && this.account.getSession() ? this.account.verify() : this.account.restore(onLocalRead))
      .finally(() => { this.pendingRestore = undefined; });
    await this.pendingRestore;
    return this.account.getState().status === 'authenticated' ? this.account.getConnection() : undefined;
  }

  /** Resume only the explicitly requested action, on the same server, while its window is still open. */
  async connectForAction(message: string, signal: AbortSignal): Promise<Connection | undefined> {
    const target = normalizeProjectServerUrl(this.configuredServer()), connection = await this.connect();
    signal.throwIfAborted();
    if (connection || !this.platform) return connection;
    this.loginAction?.finish();
    this.openLogin();
    const panel = this.loginPanel;
    if (!panel) return;
    const lifetime = AbortSignal.any([signal, this.lifetime.signal]);
    return new Promise(resolve => {
      const finish = (answer?: Connection) => {
        if (this.loginAction?.finish !== finish) return;
        this.loginAction = undefined; lifetime.removeEventListener('abort', cancel); listener.dispose();
        this.publishLogin(); resolve(answer);
      };
      const cancel = () => finish();
      const listener = this.onDidChange(state => {
        if (state.serverUrl !== target) { finish(); return; }
        const active = this.getConnection();
        if (state.status === 'authenticated' && active?.serverUrl === target) finish(active);
      });
      this.loginAction = { message, finish };
      lifetime.addEventListener('abort', cancel, { once: true });
      if (lifetime.aborted) cancel(); else this.publishLogin();
    });
  }
  getState(): AccountState {
    const state = this.account.getState();
    const connection = this.getAiConnection();
    const owner = this.aiSession && connection?.accessToken === this.aiSession.accessToken ? this.aiSession.user : undefined;
    return { ...state, aiServerUrl: this.aiSession?.serverUrl, aiConfigured: !!connection,
      ...(owner && owner.userId !== state.user?.userId && { billingAccount: owner.email || owner.displayName }),
      aiRestoring: !!(this.aiRestore || this.aiLogin), aiRestoreFailed: this.aiRestoreFailed };
  }
  getAccountScopeKey(): string | undefined {
    const state = this.account.getState();
    return this.platform && state.status === 'authenticated' ? accountScopeKey(state, this.digest) : undefined;
  }
  getUserAgentModels() { return this.userModels.models(); }
  getUserAgentModelAttributes() { return this.userModels.attributes(); }
  loadUserModels(): Promise<void> { return this.userModelsLoad ??= this.userModels.reload(); }
  getSystemModelCatalog(signal: AbortSignal) { return this.userModels.catalog(signal); }
  registerModelCatalogProvider(provider: UserModelCatalogProvider): vscode.Disposable {
    const disposable = this.userModels.registerCatalogProvider(provider);
    this.loadSettingsAi();
    return disposable;
  }
  getConnection(): Connection | undefined { return this.account.getConnection(); }
  getAiConnection(): Connection | undefined {
    // Account.getSession() only returns a verified session. A background check
    // must not drop that connection or discard its visible catalogue and usage.
    const session = [this.aiSession, this.account.getSession()].find(candidate =>
      candidate && (!candidate.expiresAt || Date.parse(candidate.expiresAt) > Date.now()));
    return session ? { serverUrl: session.serverUrl, accessToken: session.accessToken } : undefined;
  }
  connectAi(): Promise<Connection | undefined> {
    if (!this.platform || this.pendingLogout) return Promise.resolve(undefined);
    const current = this.getAiConnection();
    if (current) return Promise.resolve(current);
    if (!this.aiLogin) {
      const abort = this.aiLoginAbort = new AbortController();
      const signal = AbortSignal.any([abort.signal, this.lifetime.signal]);
      this.aiLogin = this.restoreAiConnection().then(connection => {
        if (signal.aborted) return undefined;
        if (connection) return connection;
        if (this.aiRestoreFailed || this.account.getState().status === 'error') throw new Error(t('Account verification failed.'));
        return this.openAiLogin(signal);
      }).finally(() => {
        this.aiLogin = this.aiLoginAbort = undefined;
        if (!this.lifetime.signal.aborted) void this.panel?.webview.postMessage({ type: 'account', state: this.getState() });
      });
    }
    return this.aiLogin;
  }
  private aiKey(serverUrl: string): string { return `studio.system-ai.${studioAuthChannel}.${encodeURIComponent(serverUrl)}`; }
  private parseCachedAiSession(encoded: string | undefined, serverUrl: string): Connection | undefined {
    try {
      const saved = encoded ? JSON.parse(encoded) as Partial<Connection> | null : undefined;
      if (saved?.serverUrl === serverUrl && typeof saved.accessToken === 'string' && saved.accessToken) return { serverUrl, accessToken: saved.accessToken };
    } catch { /* Ignore malformed credentials. */ }
  }
  private async reconcileAiSession(key: string, session: LoginSession, revision: number): Promise<void> {
    let saved: Connection | undefined;
    try { saved = this.parseCachedAiSession(await this.sessions.get(key), session.serverUrl); } catch { /* Treat an unreadable changed credential as unavailable. */ }
    if (this.lifetime.signal.aborted || this.aiSession !== session || this.aiSecretRevision !== revision) return;
    if (saved?.accessToken !== session.accessToken) this.publishAiSession(undefined);
  }
  private async readCachedAiSession(client: ServerClient, signal: AbortSignal): Promise<LoginSession | undefined> {
    const key = this.aiKey(client.serverUrl);
    const encoded = await this.sessions.get(key);
    signal.throwIfAborted();
    const saved = this.parseCachedAiSession(encoded, client.serverUrl);
    if (!saved) return;
    try {
      const verified = await client.verify(saved, signal);
      if (await this.sessions.get(key) === encoded) return verified;
    }
    catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof AuthError) || error.status !== 401) throw error;
      if (await this.sessions.get(key) === encoded) {
        signal.throwIfAborted();
        await this.sessions.delete(key);
      }
    }
  }
  private restoreAiConnection(): Promise<Connection | undefined> {
    if (!this.platform || this.pendingLogout) return Promise.resolve(undefined);
    const current = this.getAiConnection();
    if (current) return Promise.resolve(current);
    if (this.aiRestore) return this.aiRestore;
    const controller = this.aiRestoreAbort = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.lifetime.signal]);
    this.aiRestoreFailed = false;
    const pending = Promise.resolve().then(async () => {
      signal.throwIfAborted();
      await this.connect();
      signal.throwIfAborted();
      if (!this.getAiConnection() && this.account.getState().status !== 'error') {
        const revision = this.aiSecretRevision;
        const session = await this.readCachedAiSession(new ServerClient(this.configuredServer()), signal);
        signal.throwIfAborted();
        if (session && revision === this.aiSecretRevision && !this.getAiConnection()) this.publishAiSession(session);
      }
      return this.getAiConnection();
    }).catch(() => {
      if (!signal.aborted) this.aiRestoreFailed = true;
      return undefined;
    }).finally(() => {
      if (this.aiRestoreAbort !== controller) return;
      this.aiRestore = this.aiRestoreAbort = undefined;
      if (!signal.aborted) void this.panel?.webview.postMessage({ type: 'account', state: this.getState() });
    });
    this.aiRestore = pending;
    void this.panel?.webview.postMessage({ type: 'account', state: this.getState() });
    return pending;
  }
  private async openAiLogin(lifetime: AbortSignal): Promise<Connection | undefined> {
    const title = t('Connect to System AI');
    if (lifetime.aborted) return undefined;
    const client = new ServerAuthClient(this.configuredServer(), fetch, locale());
    const key = this.aiKey(client.serverUrl);
    return vscode.window.withProgress({ title, location: vscode.ProgressLocation.Notification, cancellable: true }, async (_progress, token) => {
      const abort = new AbortController();
      const cancellation = token.onCancellationRequested(() => abort.abort());
      const signal = AbortSignal.any([abort.signal, lifetime]);
      if (token.isCancellationRequested) abort.abort();
      let started: DeviceStart | undefined;
      try {
        signal.throwIfAborted();
        const existing = this.getAiConnection();
        if (existing) return existing;
        started = await client.start({ clientName: 'SteamHarness Studio (System AI)', source: 'desktop',device:await this.loginDevice(client.serverUrl) }, signal);
        if (!await vscode.env.openExternal(vscode.Uri.parse(started.verificationUriComplete))) throw new Error(t('Sign-in cancelled.'));
        const receipt = await client.poll(started, signal);
        const session = await new ServerClient(client.serverUrl).verify({ serverUrl: client.serverUrl, accessToken: receipt.accessToken }, signal);
        signal.throwIfAborted();
        await this.sessions.store(key, JSON.stringify({ serverUrl: session.serverUrl, accessToken: session.accessToken }));
        signal.throwIfAborted();
        this.publishAiSession(session);
        return this.getAiConnection();
      } catch (error) {
        if (started) await client.cancel(started.deviceCode).catch(() => undefined);
        if (signal.aborted) return undefined;
        throw error instanceof Error && error.message === 'expired_token' ? new Error(t('Sign-in request expired. Start again.'))
          : error instanceof Error && error.message === 'access_denied' ? new Error(t('Sign-in request was denied.')) : error;
      } finally { cancellation.dispose(); }
    });
  }
  async disconnectAi(): Promise<void> {
    this.cancelAiRestore();
    this.aiLoginAbort?.abort();
    await this.aiLogin?.catch(() => undefined);
    this.publishAiSession(undefined);
    await this.sessions.delete(this.aiKey(this.account.getState().serverUrl));
  }
  private cancelAiRestore(): void {
    this.aiRestoreAbort?.abort();
    this.aiRestore = this.aiRestoreAbort = undefined;
    this.aiRestoreFailed = false;
  }
  private logout(): Promise<void> {
    if (this.pendingLogout) return this.pendingLogout;
    this.cancelLogin();
    // A pending device flow may be finishing a session write when sign-out starts.
    this.aiLoginAbort?.abort();
    const login = this.aiLogin;
    this.aiSession = undefined;
    this.expirePlatformConnection();
    const key = this.aiKey(normalizeProjectServerUrl(this.configuredServer()));
    this.pendingLogout = Promise.all([this.account.logout(), Promise.resolve(login).catch(() => undefined).then(() => this.sessions.delete(key))])
      .then(() => undefined).finally(() => { this.pendingLogout = undefined; });
    return this.pendingLogout;
  }
  private publishAiSession(session?: LoginSession): void {
    this.aiSession = session;
    this.syncPlatformConnection();
    void vscode.commands.executeCommand('studio.internalUpdateAccountMenuState', this.menuState()).then(undefined, () => undefined);
    this.change.fire(this.getState());
    void this.panel?.webview.postMessage({ type: 'account', state: this.getState() });
  }
  private syncPlatformConnection(): void {
    if (this.grants && this.grantSubject !== this.grantOwner()) {
      this.grantSubject = this.grantOwner();
      void this.panel?.webview.postMessage({ type: 'project-grants-reset' });
      this.grants.reset();
    }
    const connection = this.getAiConnection();
    const billingChanged = this.modelBilling.setConnection(connection);
    this.userModels.setConnection(connection);
    this.sections.setConnection(connection);
    if (billingChanged && connection && this.panel?.visible && this.viewState.section === 'models') {
      void this.modelBilling.refresh('auto');
    }
    const provider = this.visibleSettingsProvider();
    if (connection && provider) void this.sections.refresh('auto', provider);
  }
  private expirePlatformConnection(): void {
    this.cancelAiRestore();
    this.modelBilling.setConnection(undefined);
    this.userModels.setConnection(undefined);
    this.sections.setConnection(undefined);
  }
  async openServerPage(path: string): Promise<void> {
    const connection = await this.connect();
    if (!connection) { this.openLogin(); return; }
    try {
      const url = await new ServerClient(connection.serverUrl).browserSession(connection, path);
      const current = this.getConnection();
      if (current?.serverUrl !== connection.serverUrl || current.accessToken !== connection.accessToken) { return; }
      await vscode.commands.executeCommand('simpleBrowser.show', url);
    } catch (error) {
    if (error instanceof AuthError && error.status === 401) { this.expirePlatformConnection(); await this.account.invalidate(connection); }
      throw error;
    }
  }
  registerSectionProvider(provider: AccountSectionProvider): vscode.Disposable {
    const disposable = this.sections.register(provider);
    const publish = () => {
      if (provider.id === 'system-ai') {
        void vscode.commands.executeCommand('studio.internalUpdateAccountMenuState', this.menuState()).then(undefined, () => undefined);
      }
      this.publishSettings();
    };
    publish();
    this.loadSettingsAi();
    return { dispose: () => { disposable.dispose(); publish(); } };
  }
  invalidate(connection: Connection): Promise<void> { this.expirePlatformConnection(); return this.account.invalidate(connection); }
  async verifyConnection(connection: Connection): Promise<void> {
    const current = this.account.getConnection();
    if (current?.serverUrl === connection.serverUrl && current.accessToken === connection.accessToken) { await this.account.verify(); }
  }

  open(options?: SettingsOpenOptions, verifyAccount = true): void | Thenable<void> {
    const target = settingsViewState(options ?? { section: this.platform ? 'account' : 'general' });
    const online = target.section === 'account' || target.section?.startsWith('provider:');
    this.viewState = online && !this.platform ? { section: 'general', target: 'user' } : target;
    if (target.section === 'account' && this.platform && verifyAccount) void this.connect().catch(() => undefined);
    const existing = this.panel;
    if (this.launchpad) {
      return vscode.commands.executeCommand('studio.internalShowLaunchpadSettings', t('Settings')).then(() => {
        // A newly mounted view receives its initial navigation in the ready handshake.
        if (existing && this.panel === existing) this.navigateSettings(existing);
      }, () => { void vscode.window.showErrorMessage(t('Unable to complete settings action.')); });
    }
    if (existing && 'reveal' in existing) {
      existing.reveal();
      this.navigateSettings(existing);
      return;
    }
    const panel = vscode.window.createWebviewPanel('studio.settings', t('Settings'), vscode.ViewColumn.Active, {
      enableScripts: true, retainContextWhenHidden: false,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist')],
    });
    this.attachPanel(panel);
  }

  private navigateSettings(panel: SettingsSurface): void {
    this.loadSettingsAi();
    this.publishSettings();
    void panel.webview.postMessage({ type: 'settings-navigate', state: this.viewState });
  }

  private visibleSettingsProvider(): string | undefined {
    if (!this.platform || !this.panel?.visible) return;
    return this.sections.getProviders().find(({ id }) =>
      this.viewState.section === (id === 'system-ai' ? 'account' : `provider:${id}`))?.id;
  }

  private loadSettingsAi(mode: AccountRefresh = 'auto'): void {
    if (!this.platform || !this.panel?.visible) return;
    const provider = this.visibleSettingsProvider();
    const models = this.viewState.section === 'models';
    if (!provider && !models) return;
    const connection = this.getAiConnection();
    this.modelBilling.setConnection(connection);
    if (connection) {
      if (provider) void this.sections.refresh(mode, provider);
      if (models) void this.modelBilling.refresh(mode);
      const force = mode !== 'auto';
      if ((models && this.userModels.state().systemAvailable) || force && this.viewState.section === 'account') {
        const result = force ? this.userModels.refreshCatalog(true) : this.userModels.catalog(this.lifetime.signal);
        void result.catch(() => undefined); // UserModels publishes the localized error.
      }
    } else if (!this.aiLogin) void this.restoreAiConnection();
  }

  private openLogin(): void {
    if (!this.platform) return;
    if (this.getState().status === 'authenticated') { this.open({ section: 'account' }, false); return; }
    if (this.loginPanel) { this.loginPanel.reveal(); this.publishLogin(); return; }
    this.attachLoginPanel(vscode.window.createWebviewPanel('studio.login', t('Sign In'), vscode.ViewColumn.Active, {
      enableScripts: true, retainContextWhenHidden: false,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist')],
    }));
  }

  private cancelLogin(): void {
    this.loginAction?.finish();
    this.loginAbort?.abort(); this.loginAbort = undefined;
    const pending = this.pendingLogin; this.pendingLogin = undefined;
    if (pending) void pending.client.cancel(pending.started.deviceCode).catch(() => undefined);
  }

  private publishLogin(): void {
    void this.loginPanel?.webview.postMessage({ type: 'account', state: this.getState(), busy: this.loginBusy, actionMessage: this.loginAction?.message, loginUrl: this.pendingLogin?.started.verificationUriComplete });
  }

  private attachLoginPanel(panel: vscode.WebviewPanel): void {
    this.loginPanel = panel;
    panel.title = t('Sign In');
    panel.iconPath = new vscode.ThemeIcon('sign-in');
    panel.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist')] };
    panel.webview.html = this.html(panel, true);
    let pageGeneration = 0;
    const listeners: vscode.Disposable[] = [];
    listeners.push(panel.onDidDispose(() => {
      if (this.loginPanel === panel) { this.loginPanel = undefined; this.cancelLogin(); }
      for (const listener of listeners) { listener.dispose(); }
    }), panel.webview.onDidReceiveMessage(async message => {
      if (this.loginPanel !== panel || !message || typeof message !== 'object') { return; }
      if (message.type === 'ready') { ++pageGeneration; this.publishLogin(); return; }
      if (message.type === 'open-account') { this.open({ section: 'account' }); panel.dispose(); return; }
      if (message.type === 'cancel-login') { this.cancelLogin(); return; }
      if (message.type !== 'login' || this.loginBusy) return;
      const generation = pageGeneration;
      const returningToAction = !!this.loginAction;
      const current = (): boolean => this.loginPanel === panel && generation === pageGeneration;
      this.loginBusy = true;
      this.publishLogin();
      let failure: string | undefined;
      const abort = new AbortController(); this.loginAbort = abort;
      try {
        await this.signInWithBrowser(this.configuredServer(), abort.signal);
        this.pendingLogin = undefined;
        if (this.getState().status === 'authenticated') {
          if (current()) { if (!returningToAction) this.open({ section: 'account' }, false); panel.dispose(); }
        }
      } catch (error) {
        failure = abort.signal.aborted ? t('Sign-in cancelled.') : error instanceof Error ? error.message === 'expired_token' ? t('Sign-in request expired. Start again.') : error.message === 'access_denied' ? t('Sign-in request was denied.') : error.message : t('Sign-in failed.');
      } finally {
        this.loginBusy = false; this.loginAbort = undefined; this.pendingLogin = undefined;
        if (current()) {
          await panel.webview.postMessage({ type: 'login-result', state: this.getState(), message: failure, actionMessage: this.loginAction?.message });
        } else { this.publishLogin(); }
      }
    }));
  }

  async loginDevice(issuer: string): Promise<DeviceIdentity> {
    if (this.nativeDevice) return this.nativeDevice(issuer);
    const key = `studio.login-device.${studioAuthChannel}.${issuer}`;
    let instanceId = this.context.globalState?.get<string>(key);
    if (!instanceId) { instanceId = crypto.randomUUID(); await this.context.globalState?.update(key,instanceId); }
    const desktop = vscode.env.uiKind === vscode.UIKind.Desktop;
    return { instanceId, client:desktop?'studio':'studio-web', name: desktop?'SteamHarness Studio':'SteamHarness Studio Web' };
  }

  private async signInWithBrowser(serverUrl: string, signal: AbortSignal): Promise<void> {
    const client = new ServerAuthClient(serverUrl, fetch, locale());
    const desktop = vscode.env.uiKind === vscode.UIKind.Desktop;
    const state = desktop ? base64State() : undefined;
    await this.account.login(serverUrl, async () => {
      const started = await client.start({
        clientName: desktop ? 'SteamHarness Studio' : 'SteamHarness Studio Web',
        device:await this.loginDevice(client.serverUrl),
        source: 'desktop',
        // A Studio device context requests a native app link. Web only needs polling.
        context: state ? { clientKind: 'studio', channel: studioAuthChannel, state } : undefined,
      }, signal);
      this.pendingLogin = { client, started, state }; this.publishLogin();
      try {
        signal.throwIfAborted();
        if (!await vscode.env.openExternal(vscode.Uri.parse(started.verificationUriComplete))) throw new Error(t('Sign-in cancelled.'));
        const token = await client.poll(started, signal);
        const session = await new ServerClient(client.serverUrl).verify({ serverUrl: client.serverUrl, accessToken: token.accessToken }, signal);
        signal.throwIfAborted(); return session;
      } catch (error) { await client.cancel(started.deviceCode).catch(() => undefined); throw error; }
    }, signal);
  }

  private runtimeStatus?: SettingsState['nodeRuntime'];
  private desktopNotificationStatus?: SettingsState['desktopNotificationStatus'];
  private settingsStatusEpoch = 0;

  private get hasDesktopNotifications(): boolean {
    return this.platform && vscode.env.uiKind === vscode.UIKind.Desktop;
  }

  private publishSettings(): void {
    if (!this.panel) { return; }
    void this.panel.webview.postMessage({ type: 'settings', state: this.settingsSnapshot() });
    this.publishModels();
    if (this.viewState.section === 'project-dependencies') void this.publishDependencies();
    const panel = this.panel, epoch = ++this.settingsStatusEpoch;
    if (this.grants && this.viewState.section === 'permissions') {
      const subject = this.grantSubject;
      const send = (rows?: Awaited<ReturnType<ProjectGrants['list']>>) => {
        if (this.panel === panel && epoch === this.settingsStatusEpoch && subject === this.grantSubject && this.viewState.section === 'permissions') {
          void panel.webview.postMessage({ type: 'project-grants', rows });
        }
      };
      void this.grants.list().then(send, () => send());
    }
    void Promise.all([
      vscode.commands.executeCommand<SettingsState['nodeRuntime']>('studio.internalGetNodeRuntime').then(value => value, () => undefined),
      this.hasDesktopNotifications ? vscode.commands.executeCommand<SettingsState['desktopNotificationStatus']>('studio.internalGetDesktopNotificationStatus').then(value => value, () => undefined) : undefined,
    ]).then(([runtime, notifications]) => {
      if (this.panel !== panel || epoch !== this.settingsStatusEpoch || (!runtime && !notifications)) return;
      this.runtimeStatus = runtime;
      this.desktopNotificationStatus = notifications;
      void panel.webview.postMessage({ type: 'settings', state: this.settingsSnapshot() });
    }, () => undefined);
  }

  private publishModels(forcePlans = false): void {
    const panel = this.panel;
    if (!panel) return;
    const visible = panel.visible && this.viewState.section === 'models';
    if (visible) void this.loadUserModels();
    const plans = visible ? this.userModels.refreshPlans(forcePlans) : undefined;
    const post = () => {
      if (this.panel === panel) void panel.webview.postMessage({ type: 'settings-models', state: this.userModels.state() });
    };
    if (visible && this.platform) void panel.webview.postMessage({ type: 'settings-model-billing', state: this.modelBilling.state() });
    post();
    if (plans) void plans.then(post);
  }

  private settingsSnapshot(): SettingsState {
    const state = settingsState(this.productInfo?.studioVersion, this.viewState.target ?? 'user', this.sections.getProviders(),
      this.languagePreference, this.hasDesktopNotifications, this.runtimeVersions);
    state.studioLogo = this.productInfo?.logo;
    this.viewState.target = state.target;
    state.nodeRuntime = this.runtimeStatus;
    state.remoteAccess = !!this.remoteAccess;
    state.projectDependencies = !!this.dependencies;
    state.archiveAvailable = !!this.archiveSettings;
    state.projectGrantsAvailable = !!this.grants;
    state.desktopNotificationStatus = this.desktopNotificationStatus;
    state.sidebar = this.sidebarSnapshot();
    return state;
  }

  private sidebarSnapshot(): SettingsState['sidebar'] {
    return this.sidebar ? { items: this.sidebar.items(), canAdd: this.sidebar.canAdd } : undefined;
  }

  setProjectDependencies(manager: DependencyManager): void {
    this.dependencies = manager;
    let owner = this.workspace();
    this.disposables.push(this.onDidChange(() => {
      const current = this.workspace();
      if (owner !== current) {
        owner = current;
        this.dependencyEpoch++;
        void this.panel?.webview.postMessage({ type: 'settings-dependencies-reset' });
      }
      this.refreshProjectDependencies();
    }));
    this.scheduleSettings();
  }

  refreshProjectDependencies(): void {
    if (this.viewState.section === 'project-dependencies') this.scheduleSettings();
  }

  private async publishDependencies(error?: string): Promise<void> {
    const panel = this.panel;
    if (!this.dependencies || !panel?.visible || this.viewState.section !== 'project-dependencies') return;
    const epoch = ++this.dependencyEpoch;
    const state = await this.dependencies.snapshot().catch(() => undefined);
    if (this.panel !== panel || !panel.visible || this.viewState.section !== 'project-dependencies' || this.dependencyEpoch !== epoch) return;
    await panel.webview.postMessage({ type: 'settings-dependencies', state, error: state ? error : t('Cannot read project dependencies.') });
  }

  setProjectSidebar(sidebar: ProjectSidebar): void {
    this.sidebar = sidebar;
    const publish = () => { if (this.panel?.visible) void this.panel.webview.postMessage({ type: 'settings-sidebar-state', state: this.sidebarSnapshot() }); };
    this.disposables.push(sidebar.onDidChange(publish), vscode.workspace.onDidGrantWorkspaceTrust(publish));
    publish();
  }

  private async readLanguagePreference(): Promise<void> {
    const value = await vscode.commands.executeCommand<string>('studio.internalGetDisplayLanguage').then(undefined, () => undefined);
    if (typeof value === 'string') { this.languagePreference = value; }
  }

  private scheduleSettings(): void {
    clearTimeout(this.settingsTimer);
    if (this.panel?.visible) { this.settingsTimer = setTimeout(() => this.publishSettings(), 100); }
  }

  private attachPanel(panel: SettingsSurface): void {
    this.panel = panel;
    panel.title = t('Settings');
    if ('reveal' in panel) panel.iconPath = new vscode.ThemeIcon('settings-gear');
    panel.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist')] };
    panel.webview.html = this.html(panel);
    let busy = false;
    let sidebarBusy = false;
    let dependencyBusy = false;
    let dependencyView = 0;
    let pageGeneration = 0;
    let modelsAbort = new AbortController();
    let wantsUpdates = false;
    let watchingUpdates = false;
    const watchUpdates = (refresh = false): void => {
      const watch = wantsUpdates && this.panel === panel && panel.visible;
      if (watch === watchingUpdates && !(watch && refresh)) return;
      watchingUpdates = watch;
      void vscode.commands.executeCommand('studio.internalWatchUpdateState', watch).then(undefined, () => undefined);
    };
    const listeners: vscode.Disposable[] = [];
    const onVisible = (): void => {
      watchUpdates();
      if (!panel.visible) dependencyView++;
      if (!panel.visible) return;
      this.loadSettingsAi(); this.publishSettings();
    };
    listeners.push('reveal' in panel ? panel.onDidChangeViewState(onVisible) : panel.onDidChangeVisibility(onVisible));
    listeners.push(panel.onDidDispose(() => {
      modelsAbort.abort();
      wantsUpdates = false;
      watchUpdates();
      if (this.panel === panel) { this.panel = undefined; }
      for (const listener of listeners) { listener.dispose(); }
    }), panel.webview.onDidReceiveMessage(async (message) => {
      if (this.panel !== panel || !message || typeof message !== 'object') { return; }
      if (message.type === 'ready') {
        modelsAbort.abort(); modelsAbort = new AbortController();
        const generation = ++pageGeneration;
        await this.readLanguagePreference();
        if (this.panel !== panel || pageGeneration !== generation) { return; }
        this.loadSettingsAi();
        this.publishSettings();
        await panel.webview.postMessage({ type: 'account', state: this.getState() });
        await panel.webview.postMessage({ type: 'account-sections', states: this.sections.getStates() });
        await panel.webview.postMessage({ type: 'settings-navigate', state: this.viewState });
        return;
      }
      if (message.type === 'settings-previews' && ['list','preview','uninstall'].includes(message.action)) {
        const generation = pageGeneration;
        let result;
        try {
          let failed = false;
          const update = message.action !== 'list' && panel.visible && await Promise.resolve(vscode.commands.executeCommand('studio.internalStoreExtension', {
            action: message.action, extensionId: message.extensionId, entryId: message.entryId, releaseId: message.releaseId, capability: message.capability,
          })).catch(() => { failed = true; });
          result = await vscode.commands.executeCommand<import('./settings-types').PreviewExtensionState>('studio.internalStoreExtension', { action: 'list' });
          if (failed) result.error = t('Cannot change the extension. Refresh and try again.');
          if (update === true) result.notice = t('Extension changed. Reload Studio if prompted.');
        } catch { result = { items: [], error: t('Cannot change the extension. Refresh and try again.') }; }
        if (this.panel === panel && generation === pageGeneration) await panel.webview.postMessage({ type: 'settings-previews-result', requestId: message.requestId, result });
        return;
      }
      if (message.type === 'settings-update-watch') {
        wantsUpdates = message.active === true;
        watchUpdates(true);
        return;
      }
      if (message.type === 'settings-update-action') {
        if (!['check', 'download', 'apply', 'restart'].includes(message.action)) return;
        const generation = pageGeneration;
        const completed = watchingUpdates && await vscode.commands.executeCommand('studio.internalRunUpdateAction', message.action).then(() => true, () => false);
        if (this.panel === panel && pageGeneration === generation) {
          void panel.webview.postMessage({ type: 'settings-update-action-completed', completed });
        }
        return;
      }
      if (message.type === 'settings-view-state') {
        const previous = this.viewState.section;
        this.viewState = settingsViewState(message.state);
        if (previous !== this.viewState.section || this.viewState.query) dependencyView++;
        if (this.platform && previous !== 'account' && this.viewState.section === 'account') void this.connect();
        if (previous !== this.viewState.section) this.loadSettingsAi();
        if (previous !== 'permissions' && this.viewState.section === 'permissions') this.publishSettings();
        if (previous !== this.viewState.section && this.viewState.section === 'project-dependencies') void this.publishDependencies();
        if (previous !== 'models' && this.viewState.section === 'models') this.publishModels();
        return;
      }
      if (message.type === 'settings-dependencies' && this.dependencies && !dependencyBusy) {
        const generation = pageGeneration, view = dependencyView;
        const active = () => this.panel === panel && panel.visible && generation === pageGeneration
          && view === dependencyView && this.viewState.section === 'project-dependencies' && !this.viewState.query;
        if (!active()) return;
        if (message.action === 'refresh') { await this.publishDependencies(); return; }
        if (!['bind','revoke','history'].includes(message.action)) return;
        const removing = message.action === 'revoke' || message.action === 'history' && message.enabled === false;
        dependencyBusy = true;
        let failure: string | undefined;
        try {
          if (!removing && !vscode.workspace.isTrusted) failure = t('Trust the current workspace first.');
          else if (!await this.dependencies.edit(message, () => active() && (removing || vscode.workspace.isTrusted))) {
            failure = t('Project dependencies changed. Review the current permissions and try again.');
          }
        } catch { failure = t('Could not save project dependencies.'); }
        finally { dependencyBusy = false; }
        if (this.panel === panel && generation === pageGeneration) await this.publishDependencies(active() ? failure : undefined);
        return;
      }
      if (this.grants && panel.visible && this.viewState.section === 'permissions') {
        if (message.type === 'refresh-project-grants') { this.publishSettings(); return; }
        if (message.type === 'revoke-project-grant' && typeof message.id === 'string' && /^[a-f0-9]{64}$/.test(message.id)) {
          const generation = pageGeneration, subject = this.grantSubject;
          try { await this.grants.revoke(message.id); }
          catch {
            if (this.panel === panel && generation === pageGeneration && subject === this.grantSubject) {
              void panel.webview.postMessage({ type: 'project-grant-revoke-failed', id: message.id });
              void vscode.window.showErrorMessage(t('Could not revoke project access.'));
            }
          }
          this.publishSettings(); return;
        }
      }
      if (this.remoteAccess && message.type === 'settings-remote-access' && typeof message.requestId === 'string' && message.requestId.length <= 64) {
        const input = message.input as RemoteAccessAction | { action: 'copy'; value: string } | undefined;
        if (!input || !['status', 'start', 'stop', 'logout', 'generate', 'revoke', 'copy'].includes(input.action)) return;
        const generation = pageGeneration;
        let result: unknown;
        try {
          if (input.action === 'copy') {
            if (typeof input.value !== 'string' || input.value.length > 512) return;
            await vscode.env.clipboard.writeText(input.value);
            result = { copied: true };
          } else result = await this.remoteAccess(input);
        } catch { result = { error: 'unavailable' }; }
        if (this.panel === panel && generation === pageGeneration) await panel.webview.postMessage({ type: 'settings-remote-access-result', requestId: message.requestId, result });
        return;
      }
      if (this.sidebar && message.type === 'settings-sidebar' && !sidebarBusy) {
        const { action, id } = message;
        if (action !== 'add' && (!['up', 'down', 'toggle', 'remove'].includes(action) || typeof id !== 'string' || id.length > 80)) return;
        const generation = pageGeneration;
        sidebarBusy = true;
        let failure: string | undefined;
        try { await this.sidebar.edit(action === 'add' ? { action } : { action, id }); }
        catch (error) { failure = error instanceof Error ? error.message : t('Unable to save setting.'); }
        finally {
          sidebarBusy = false;
          if (this.panel === panel) await panel.webview.postMessage({ type: 'settings-sidebar-state', state: this.sidebarSnapshot(), done: true, error: generation === pageGeneration ? failure : undefined });
        }
        return;
      }
      if (this.platform && message.type === 'settings-models-account') {
        this.open({ section: 'account', target: 'user' });
        return;
      }
      if (this.platform && message.type === 'connect-system-ai' && this.visibleSettingsProvider()) {
        try {
          if (await this.connectAi()) this.loadSettingsAi();
        }
        catch (error) { void vscode.window.showErrorMessage(error instanceof Error ? error.message : t('Sign-in failed.')); }
        return;
      }
      if (message.type === 'retry-system-ai' && this.visibleSettingsProvider()) { this.loadSettingsAi('manual'); return; }
      if (message.type === 'retry-model-plans' && this.platform && panel.visible && this.viewState.section === 'models') {
        this.publishModels(true); return;
      }
      if (this.platform && panel.visible && this.viewState.section === 'models' && message.type === 'settings-model-billing-action') {
        const connection = this.getAiConnection();
        this.modelBilling.setConnection(connection);
        if (!connection || this.pendingLogout || message.scope !== this.modelBilling.state().scope) return;
        if (message.action === 'refresh') {
          await this.modelBilling.refresh('manual');
        } else if (message.action === 'recharge' && this.modelBilling.canRecharge(message.scope)) {
          const url = new ServerClient(connection.serverUrl).serverUrl + '/settings/ai#ai-balance';
          try {
            if (!await vscode.env.openExternal(vscode.Uri.parse(url))) throw new Error();
          } catch {
            void vscode.window.showErrorMessage(t('Unable to open the top-up form.'));
          }
        }
        return;
      }
      if (this.platform && panel.visible && this.viewState.section === 'models' && message.type === 'settings-model-billing-update' &&
          typeof message.requestId === 'string' && message.requestId.length <= 100) {
        const generation = pageGeneration;
        this.modelBilling.setConnection(this.getAiConnection());
        let error: string | undefined;
        try {
          if (this.pendingLogout || !await this.modelBilling.update(message.scope, message.model, message.change)) {
            error = t('Refresh AI billing and try again.');
          } else {
            this.sections.invalidateBillingPreview();
            void this.userModels.refreshAfterBillingChange().catch(() => undefined);
          }
        } catch (failure) {
          error = failure instanceof Error ? failure.message : t('Unable to save billing settings. Refresh and try again.');
        }
        if (this.panel === panel && generation === pageGeneration && message.scope === this.modelBilling.state().scope) {
          await panel.webview.postMessage({ type: 'settings-model-billing-result', requestId: message.requestId, error });
        }
        return;
      }
      if (message.type === 'settings-models' && typeof message.requestId === 'string' && message.requestId.length <= 100) {
        const generation = pageGeneration, signal = modelsAbort.signal;
        if (message.action === 'import-attributes') {
          if (!this.platform || !panel.visible || this.viewState.section !== 'models') return;
          let result;
          try {
            await this.restoreAiConnection();
            result = { attributes: await this.userModels.importAttributes(message.modelId, signal) };
          } catch (error) {
            result = { message: error instanceof Error ? error.message : t('Unable to import system AI settings.') };
          }
          if (this.panel === panel && generation === pageGeneration && !signal.aborted) {
            await panel.webview.postMessage({ type: 'settings-model-attributes', requestId: message.requestId, ...result });
          }
          return;
        }
        try {
          await this.loadUserModels();
          if (message.action === 'catalog') {
            if (this.platform) await this.restoreAiConnection();
            if (this.platform && this.viewState.section === 'models') void this.modelBilling.refresh('manual');
            const catalog = await this.userModels.refreshCatalog(true);
            if (this.panel === panel && generation === pageGeneration && !signal.aborted) await panel.webview.postMessage({ type: 'settings-model-catalog', requestId: message.requestId, catalog });
          } else {
            await this.userModels.update(message, signal);
            if (this.panel === panel && generation === pageGeneration && !signal.aborted) await panel.webview.postMessage({ type: 'settings-models-result', requestId: message.requestId, state: this.userModels.state() });
          }
        } catch (error) {
          if (this.panel === panel && generation === pageGeneration && !signal.aborted) await panel.webview.postMessage({ type: message.action === 'catalog' ? 'settings-model-catalog' : 'settings-models-result', requestId: message.requestId,
            message: error instanceof Error ? error.message : t('Unable to save model.'), state: this.userModels.state() });
        }
        return;
      }
      if (message.type === 'settings-target' && ['user', 'workspace'].includes(message.target)) {
        this.viewState.target = message.target;
        this.publishSettings();
        return;
      }
      if (message.type === 'settings-update' && typeof message.key === 'string') {
        const generation = pageGeneration;
        const target = message.target as SettingsTarget;
        const write = this.settingWrites.then(() => updateSetting(message.key, message.value, target, message.reset === true));
        this.settingWrites = write.catch(() => undefined);
        let failure: string | undefined;
        try {
          await write;
        } catch (error) {
          failure = error instanceof Error ? error.message : t('Unable to save setting.');
        }
        if (this.panel !== panel || pageGeneration !== generation) { this.publishSettings(); return; }
        await panel.webview.postMessage({
          type: failure === undefined ? 'settings-saved' : 'settings-error', key: message.key, target,
          message: failure, state: this.settingsSnapshot(),
        });
        return;
      }
      if (message.type === 'settings-language') {
        const generation = pageGeneration;
        let failure: string | undefined;
        const write = this.languageWrites.then(async () => {
          if (!['system', 'en', 'zh-cn'].includes(message.value)) { throw new Error(t('Unsupported display language.')); }
          const value = await vscode.commands.executeCommand<string>('studio.internalSetDisplayLanguage', message.value);
          if (typeof value !== 'string') { throw new Error(t('Unable to save display language.')); }
          this.languagePreference = value;
        });
        this.languageWrites = write.catch(() => undefined);
        try {
          await write;
        } catch (error) {
          failure = error instanceof Error ? error.message : t('Unable to save display language.');
        }
        if (this.panel !== panel || pageGeneration !== generation) { this.publishSettings(); return; }
        await panel.webview.postMessage({ type: 'settings-language-result', value: this.languagePreference, message: failure });
        return;
      }
      if (message.type === 'settings-archive' && this.archiveSettings) {
        const generation = pageGeneration, workspace = this.workspace();
        const result = await this.archiveSettings(message).catch(() => ({error:t('Unable to update the archive. Try again.')}));
        if (this.panel === panel && generation === pageGeneration && workspace === this.workspace()) {
          await panel.webview.postMessage({type:'settings-archive-result', requestId:message.requestId, result});
        }
        return;
      }
      if (message.type === 'settings-action') {
        const commands: Record<string, string> = {
          keybindings: 'workbench.action.openGlobalKeybindings',
          'json-user': 'workbench.action.openSettingsJson', 'json-workspace': 'workbench.action.openWorkspaceSettingsFile',
        };
        try {
          if (!this.launchpad && Object.hasOwn(commands, message.action)) { await vscode.commands.executeCommand(commands[message.action]); }
          else if (message.action === 'notification-settings' && this.hasDesktopNotifications) {
            if (!await vscode.commands.executeCommand<boolean>('studio.internalOpenNotificationSettings')) throw new Error('Notification settings unavailable');
          } else if (message.action === 'documentation' || message.action === 'github' || message.action === 'server') {
            await vscode.commands.executeCommand('studio.openLaunchpadResource', message.action === 'documentation' ? 'docs' : message.action);
          }
        } catch { await panel.webview.postMessage({ type: 'settings-error', message: t('Unable to complete settings action.') }); }
        return;
      }
      if (message.type === 'open-login') {
        if (this.launchpad) {
          try { await vscode.commands.executeCommand('studio.launchpadSignIn'); }
          catch (error) { if (this.panel === panel) await panel.webview.postMessage({ type: 'error', message: error instanceof Error ? error.message : t('Sign-in failed.') }); }
        } else { this.openLogin(); }
        return;
      }
      if (!this.platform) return;
      const exclusive = ['verify', 'logout'].includes(message.type);
      if (exclusive && busy) { return; }
      if (exclusive) { busy = true; }
      try {
        if (message.type === 'verify') {
          await this.connect();
          const provider = this.visibleSettingsProvider();
          if (provider) await this.sections.refresh('manual', provider);
        }
        else if (message.type === 'logout') { await this.logout(); }
        else if (message.type === 'refresh-sections') {
          await this.sections.refresh('manual', typeof message.providerId === 'string' ? message.providerId : this.visibleSettingsProvider());
        }
        else if (message.type === 'section-action' && typeof message.providerId === 'string' && typeof message.action === 'string') {
          try { await this.sections.runAction(message.providerId, message.action); }
          catch { throw new Error(t("Unable to complete account action.")); }
        } else if (message.type === 'open-profile' || message.type === 'open-sessions') {
          const route = message.type === 'open-profile' ? '/settings/profile' : '/settings/devices';
          await vscode.env.openExternal(vscode.Uri.parse(`${this.getState().serverUrl}${route}`));
        } else if (message.type === 'copy' && ['userId', 'email'].includes(message.field)) {
          const state = this.getState();
          const value = message.field === 'userId' ? state.user?.userId : state.user?.email;
          if (value) {
            await vscode.env.clipboard.writeText(value);
            await panel.webview.postMessage({ type: 'copied', field: message.field });
          }
        }
      } catch (error) {
        await panel.webview.postMessage({ type: 'error', message: error instanceof Error ? error.message : t("Sign-in failed.") });
      } finally {
        if (exclusive) {
          busy = false;
          await panel.webview.postMessage({ type: 'account', state: this.getState() });
        }
      }
    }));
  }

  private html(panel: SettingsSurface, login = false): string {
    const webview = panel.webview;
    const asset = (name: string): string => webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'dist', name)).toString();
    const nonce = globalThis.crypto.randomUUID().replace(/-/g, '');
    const entry = login ? 'login' : 'account';
    const title = login ? t('Sign In') : t('Settings');
    return `<!doctype html><html lang="${vscode.env.language}"><head>${webviewContextMenu(this.context, panel)}<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; font-src ${webview.cspSource}; img-src ${webview.cspSource} https: http: data:; script-src 'nonce-${nonce}';">
      <link rel="stylesheet" href="${asset('codicons/codicon.css')}"><link rel="stylesheet" href="${asset(`${entry}-ui.css`)}"><title>${title}</title></head>
      <body data-platform="${this.platform}"${this.launchpad ? ' data-launchpad="true"' : ''}><main id="${entry}-app"></main>${localizationHtml(nonce)}<script nonce="${nonce}" src="${asset(`${entry}-ui.js`)}"></script></body></html>`;
  }

  dispose(): void {
    this.lifetime.abort();
    this.cancelLogin();
    clearTimeout(this.settingsTimer);
    clearTimeout(this.billingFocusTimer);
    void vscode.commands.executeCommand('setContext', 'studio.accountAvailable', false);
    void vscode.commands.executeCommand('setContext', 'studio.platformAvailable', false);
    if (this.panel) {
      if ('dispose' in this.panel) this.panel.dispose();
      else void vscode.commands.executeCommand('studio.internalCloseLaunchpadSettings').then(undefined, () => undefined);
    }
    this.loginPanel?.dispose();
    this.sections.dispose();
    this.modelBilling.dispose();
    for (const disposable of this.disposables) { disposable.dispose(); }
  }
}

export async function activateProjectAccount(context: vscode.ExtensionContext, modelWriteLock?: UserModelWriteLock, platform = false,
  serverUrl?: string, digest?: (value: string) => string, remoteAccess?: RemoteAccessHandler, sessions?: AccountSessions,
  workspaceFactory?: (owner: string) => AccountWorkspace, nativeDevice?: (server: string) => Promise<DeviceIdentity>,
  modelStorage?: UserModelStorage, grantStorage?: GrantStorage): Promise<AccountController> {
  const account = new AccountController(context, modelWriteLock, platform, serverUrl, digest, remoteAccess, sessions, workspaceFactory, nativeDevice, modelStorage, grantStorage);
  context.subscriptions.push(account);
  await account.initialize();
  return account;
}

function base64State(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
}
