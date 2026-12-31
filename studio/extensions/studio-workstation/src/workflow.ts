import type { StoreUpgradeStatus } from './store-project-updates.mts';
import { readProjectHistory } from './project-history';
import { wasImportedFromStore } from './projects';
import { t } from './localization';
import * as vscode from 'vscode';
import { projectWindowAppearance, projectEntryCatalog, entryAvatar, type WindowAppearance } from './project-window-appearance';
import { PublishedProjectLookup, type PublishedProjects } from '../../../upstream/vscode/src/vs/workbench/browser/studioPublishedProjects';
import { projectDisplayName, projectWindowKey, type Project } from './workflow-types';
import type { AccountController } from './workflow-auth';
import type { Launcher, WebSession } from './workflow-cli-types';
import { projectFrameHtml, projectOpeningHtml, projectConversationId, type ConversationSelection, type ProjectWindowChrome } from './workflow-webview';
import { AssistantViewProvider, type AssistantConversation, type BotManagementPanel } from './assistant-view';
import { ToolInstances } from './tool-instances';
import { TraceView } from './workflow-trace-view';
import { resourceProjectDirectories } from './project-catalog';
import { assistantWorkspaceAvailable, DEVELOPER_ASSISTANT_PROJECT_ID } from './assistant-workspace';
import { bindProjectClipboard } from './workflow-clipboard';
import { webviewContextMenuId } from './webview-context-menu';
import { bindProjectPathPicker } from './workflow-path-picker';
import { bindProjectPathOpen } from './workflow-path-open';
import { bindProjectBrowserOpen, openBrowserLink } from './workflow-browser-open';
import { bindProjectDownload } from './workflow-download';
import { bindProjectUsage } from './workflow-project-usage';
import { openProjectUserSettings } from './workflow-user-settings';
import { conversationViewer } from './conversation-viewer';
import { ProjectFileIcons } from './workflow-file-icons';
import { bindProjectResourceCards, type ResourceCardResult } from './workflow-resource-cards';
import type { ProjectIcons } from './project-icons';
import { openProjectFolder, openReleaseProjectWindow } from './project-window';
import { StudioModeController, type ReleaseStartupIssue } from './studio-mode';
import { remoteWorkbench } from './remote-workbench';
import { RemoteProjectWindow, type RemoteWindowTarget } from './remote-project-window';
import { chooseProjectTab, libraryProjectTabs } from './project-tabs';
import { ProjectWindowsProvider } from './project-windows-view';
import { SideResourcePreview } from './workflow-resource-preview';
import type { ProjectSidebar } from './project-sidebar';
import { findProjectCandidates, ignoredProjectDirectories } from './project-candidates';
import { registerRuntimeDependencyIndicators } from './project-runtime-dependency-lenses';
import { entryNavigation, revealEntry, type EntryNavigation } from './entry-navigation';
import { bindWorkbenchGit, registerGitReviewView } from './workflow-bot-git';
import { ChatUpgradeRequired, registerBotChatView, type BotChatPreview } from './bot-chat-view';
import { documentPreviewView } from './document-preview-types';
import type { ProjectDependencyProgress } from './project-dependency-progress';
import type { ProjectProcessSources, ProjectReplacementScope } from './workflow-process-ipc';

class ProjectCatalog {
  private readonly change = new vscode.EventEmitter<void>();
  readonly onDidChange = this.change.event;
  private published = '';
  projects: Project[] = [];
  refresh(): void {
    const signature = JSON.stringify(this.projects.map(({ uri, id, entryId, name, aggregateName, projectType, projectCard, aggregateProjectCard, entries, defaultEntry, folderPath, manifest, distribution }) => ({ uri, id, entryId, name, aggregateName, projectType, projectCard, aggregateProjectCard, entries, defaultEntry, folderPath, distribution, version: manifest?.version, description: manifest?.description })));
    if (signature === this.published) { return; }
    this.published = signature;
    this.change.fire();
  }
  dispose(): void { this.change.dispose(); }
}

export async function activateProject(context: vscode.ExtensionContext, launcher: Launcher, output: vscode.OutputChannel, account: AccountController, projectIcons: ProjectIcons,
  sidebar: ProjectSidebar, dependencyProgress: ProjectDependencyProgress): Promise<{
  getProjects(): Project[]; getAppearance(project: Project): WindowAppearance; onDidChangeProjects: vscode.Event<void>; refreshResources(): Promise<void>;
}> {
  const provider = new ProjectCatalog();
  const listings = new PublishedProjectLookup();
  const appearanceChanges = new vscode.EventEmitter<void>();
  context.subscriptions.push(appearanceChanges);
  const usesProjectIdentity = (project: Project) => !project.assistant && !project.folderBot && !project.builtin;
  const appearance = (project: Project) => {
    if (!usesProjectIdentity(project)) return projectWindowAppearance(project);
    const local = projectIcons.metadata(project.uri);
    const storeImported = local && (local.distribution === 'download' || local.distribution === 'release')
      && wasImportedFromStore(readProjectHistory(context).imported, project.uri, local);
    return projectWindowAppearance(project, local, listings.get(project.id), account.platform ? listings.status(project.id) : undefined, storeImported);
  };
  const projectWindows = new ProjectWindowsProvider(appearance);
  const fileIcons = new ProjectFileIcons();
  const sideResourcePreview = new SideResourcePreview();
  const resourceBindings = new Map<vscode.WebviewPanel, vscode.Disposable[]>();
  const assistantEntries = new WeakMap<vscode.WebviewView, { entry: string; hasFolder: boolean }>();
  context.subscriptions.push(sideResourcePreview);
  context.subscriptions.push(fileIcons);
  const workspaces = new Map<vscode.WebviewPanel, { panel: vscode.WebviewPanel; project: Project; session: WebSession; running: boolean; loaded: boolean; ready: Promise<void>; close(): Promise<void>; openConversation(id: string): void; openBotPanel(panel: BotManagementPanel): void }>();
  const findWorkspace = (project: Project, primary = false) => {
    const candidates = [...workspaces.values()].filter(entry => projectWindowKey(entry.project) === projectWindowKey(project) && (!primary || entry.panel.viewType === 'studio.project'));
    return candidates.find(entry => entry.panel.active) ?? candidates.find(entry => entry.running) ?? candidates[0];
  };
  const opening = new Map<string, { panel: vscode.WebviewPanel; ready: Promise<AssistantConversation> }>();
  const starting = new Map<AbortController, Project>();
  const startingSources = new Map<AbortController, ProjectProcessSources>();
  const startingDone = new Map<AbortController, Promise<void>>();
  const settling = new Map<string, Promise<void>>();
  const terminals = new Map<vscode.Terminal, string>();
  const sessions = new Set<WebSession>();
  const sessionSources = new Map<WebSession, ProjectProcessSources>();
  const sessionScopes = new WeakMap<WebSession, ReturnType<AccountController['workspace']>>();
  const sessionStops = new Map<WebSession, () => Promise<void>>();
  const upgrading = new Map<string, ProjectReplacementScope>();
  let disposed = false, scanEpoch = 0;
  let initialScan = Promise.resolve();
  let projectScanReady = false;
  let lockedWindow = false;
  let remoteWindow: RemoteProjectWindow | undefined;
  let releaseIssue: ReleaseStartupIssue | undefined, installingRelease = false;
  let failedRuntime: { root: string; message: string } | undefined;
  const releaseLifetime = new AbortController();
  context.subscriptions.push({ dispose: () => releaseLifetime.abort() });
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let entryTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshing: Promise<void> | undefined;
  let refreshRequested = false;
  let resumeRefresh: (() => void) | undefined;
  let steamPreparation: AbortController | undefined;
  let windowChrome: ProjectWindowChrome = { active: false, height: 52, left: 0, right: 0, revision: 0 };
  const chromeFor = (uri: string, panel: vscode.WebviewPanel | vscode.WebviewView): ProjectWindowChrome => ({
    ...windowChrome,
    active: windowChrome.active && windowChrome.projectUri === uri && panel.visible && 'viewType' in panel && panel.viewType === 'studio.project',
  });
  const syncPanelChrome = (panel: vscode.WebviewPanel, uri: string): void => {
    void panel.webview.postMessage({ type: 'workflow-host', windowChrome: chromeFor(uri, panel) });
  };
  const syncWindowChrome = (): void => {
    remoteWindow?.syncChrome();
    for (const entry of workspaces.values()) {
      syncPanelChrome(entry.panel, entry.project.uri);
    }
  };
  const activeProject = (): Project | undefined => {
    const uri = vscode.window.activeTextEditor?.document.uri;
    return (uri ? [...provider.projects].sort((a, b) => b.uri.length - a.uri.length).find(entry => uri.toString().startsWith(`${entry.uri}/`)) : undefined)
      ?? [...workspaces.values()].find(workspace => workspace.panel.active)?.project;
  };
  const currentProject = (): Project | undefined => {
    // A file or a second project in Steam's tools pane must not retarget the window's project actions.
    if (windowChrome.active && windowChrome.projectUri) {
      const primary = [...workspaces.values()].find(({ panel, project }) => panel.visible && panel.viewType === 'studio.project' && project.uri === windowChrome.projectUri);
      const root = primary?.project ?? provider.projects.find(project => project.uri === windowChrome.projectUri && project.entryId === project.defaultEntry);
      if (root) { return root; }
    }
    return activeProject() ?? provider.projects[0];
  };
  const theme = (): 'light' | 'dark' => [vscode.ColorThemeKind.Light, vscode.ColorThemeKind.HighContrastLight].includes(vscode.window.activeColorTheme.kind) ? 'light' : 'dark';
  const usesProject = (sources: ProjectProcessSources, uri: string, scope: ProjectReplacementScope): boolean => {
    const overlaps = (directory: string) => {
      const source = vscode.Uri.file(directory).toString();
      return source === uri || source.startsWith(`${uri}/`) || uri.startsWith(`${source}/`);
    };
    const runtimeOnly = scope === 'runtime' || (typeof scope === 'object' && sources[0] === scope.keepAssistant);
    return runtimeOnly ? overlaps(sources[0]) : sources.some(overlaps);
  };
  const assertNotUpgrading = (sources: ProjectProcessSources): void => {
    if ([...upgrading].some(([uri, scope]) => usesProject(sources, uri, scope))) { throw new Error(t('This project is being upgraded. Wait for the upgrade to finish.')); }
  };
  const entryPanels = new Map<string, { panel: vscode.WebviewPanel; startup: Promise<AssistantConversation> }>();
  const externalProjects = new Map<string, Project>();
  let resourceEpoch = 0;
  const refreshResources = async () => {
    const epoch = ++resourceEpoch;
    if (!sessions.size || disposed || !vscode.workspace.isTrusted) return;
    const scope = account.workspace?.();
    const imported = await resourceProjectDirectories(context, launcher.readLocalProjectId, !scope);
    if (disposed || epoch !== resourceEpoch || account.workspace?.() !== scope || !vscode.workspace.isTrusted) return;
    const directories = [...new Set([...provider.projects.map(project => project.folderPath), ...imported])];
    for (const session of sessions) {
      const previous = sessionSources.get(session);
      if (!previous || sessionScopes.get(session) !== scope) continue;
      session.updateResourceProjects(directories);
      sessionSources.set(session, [previous[0], ...directories]);
    }
  };
  const sidebarProjects = new Set<Project>();
  const findProject = (uri: string, entryId?: string): Project | undefined => {
    const candidates = [...provider.projects, ...externalProjects.values()].filter(project => project.uri === uri);
    return candidates.find(project => project.entryId === (entryId ?? project.defaultEntry));
  };
  const resolveProjectTab = async (uri: vscode.Uri, entryId?: string, library?: { id?: string; current(): boolean }): Promise<Project> => {
    if (uri.scheme !== 'file' || uri.authority || uri.query || uri.fragment) throw new Error(t('Select a SteamHarness project folder.'));
    const known = findProject(uri.toString(), entryId);
    if (library) {
      if (library.id && launcher.readLocalProjectId && await launcher.readLocalProjectId(uri.fsPath) !== library.id) {
        throw new Error(t('The project entry has changed or is no longer available.'));
      }
      if (!library.current() || (known && library.id && known.id !== library.id)) throw new Error(t('The project entry has changed or is no longer available.'));
    }
    // A second inspection must not retire the exact descriptor being used by
    // an opening side tab, even before it registers in workspaces.
    const inUse = (item: Project) => findWorkspace(item)?.running || [...starting.values()].includes(item);
    if (known && (!library || inUse(known))) return known;
    const inspected = await launcher.inspect([uri.fsPath]);
    if (library && !library.current()) throw new Error(t('The project entry has changed or is no longer available.'));
    const candidates = inspected.projects.filter(project => project.folderPath === uri.fsPath && (!library?.id || project.id === library.id))
      .map(project => ({...project, uri: uri.toString()}));
    let project = candidates.find(project => project.entryId === (entryId ?? project.defaultEntry));
    if (!project) throw new Error(inspected.errors.join("\n") || t("Select a SteamHarness project folder."));
    if (!disposed) for (const candidate of candidates) {
      const key = projectWindowKey(candidate);
      const existing = externalProjects.get(key);
      if (!existing || !inUse(existing)) externalProjects.set(key, candidate);
      else if (candidate === project && existing.id === project.id && existing.projectType === project.projectType) project = existing;
    }
    return project;
  };
  const projectAvailable = (project: Project): boolean => {
    const roots = vscode.workspace.workspaceFolders ?? [];
    return !disposed && vscode.workspace.isTrusted && (sidebarProjects.has(project) || (project.assistant
      ? assistantWorkspaceAvailable(project.assistant, roots.filter(folder => folder.uri.scheme === 'file').map(folder => ({ uri: folder.uri.toString(), folderPath: folder.uri.fsPath, name: folder.name })))
      : project.builtin === 'analysis' || externalProjects.get(projectWindowKey(project)) === project || roots.some(root => project.uri === root.uri.toString() || project.uri.startsWith(`${root.uri.toString()}/`))));
  };
  const updateEntry = (): void => {
    clearTimeout(entryTimer); entryTimer = undefined;
    if (disposed) { return; }
    if (account.platform) {
      const projects = [...provider.projects, ...externalProjects.values(), ...starting.values(), ...[...workspaces.values()].map(view => view.project)];
      const scope = account.getState();
      listings.update(projects.filter(usesProjectIdentity).map(project => project.id), JSON.stringify([scope.serverUrl, scope.user?.userId]),
        ids => Promise.resolve(vscode.commands.executeCommand<PublishedProjects>('studio.internalReadPublishedProjects', ids)), scheduleEntry);
    }
    appearanceChanges.fire();
    const windows = [...new Map([...externalProjects.values(),...sidebarProjects,...provider.projects]
      .filter(usesProjectIdentity).map(project=>[projectWindowKey(project),project])).values()];
    projectWindows.update(windows, activeProject());
    const target = currentProject();
    const boards = [...externalProjects.values()].filter(project => project.projectType === 'kanban' && findWorkspace(project)?.running);
    const traceProjects = [...new Map([...boards, ...provider.projects, ...sidebarProjects].map(project => [projectWindowKey(project), project])).values()];
    trace.update(traceProjects, target);
    toolInstances.update(traceProjects, target);
    updateRuntimeDependencyStatus?.();
    void vscode.commands.executeCommand('setContext', 'studio.projectAvailable', !!target);
    const workspace = target ? findWorkspace(target) : undefined;
    const roots = vscode.workspace.workspaceFolders;
    const windowRoot = roots?.[0]?.uri.toString();
    const releaseProject = provider.projects.find(project => project.uri === windowRoot && (lockedWindow || project.distribution === 'release') && project.entryId === project.defaultEntry);
    void vscode.commands.executeCommand('setContext', 'studio.projectReleaseAvailable', projectScanReady && !lockedWindow && !releaseProject && !!target && target.distribution !== 'release' && !!launcher.prepareDistribution);
    // A project discovered under the opened folder is still runnable in the IDE,
    // but must not take over that folder's Steam surface.
    const folder = !lockedWindow && !vscode.workspace.workspaceFile && roots?.length === 1 && !provider.projects.some(project => project.uri === windowRoot);
    const headerProject = folder ? undefined : releaseProject ?? target;
    const headerWorkspace = releaseProject ? findWorkspace(releaseProject) : workspace;
    if (projectScanReady || installingRelease) {
      if (remoteWindow) {
        mode.update(!remoteWindow.issue, remoteWindow.target.projectUri, remoteWindow.ready, true, remoteWindow.appearance, remoteWindow.issue);
        return;
      }
      const available = vscode.workspace.isTrusted && (folder || !!headerProject);
      void vscode.commands.executeCommand('setContext', 'studio.steamAvailable', available);
      mode.update(available, headerProject?.uri, folder || !!headerWorkspace?.running && headerWorkspace.loaded, !!releaseProject,
        headerProject ? { ...appearance(headerProject),
          ...(releaseProject && launcher.isBuiltinProjectDirectory?.(releaseProject.folderPath) && releaseProject.id === DEVELOPER_ASSISTANT_PROJECT_ID && { builtinAssistant: true }),
        } : undefined,
        lockedWindow && !releaseProject ? releaseIssue : undefined, folder ? 'folder' : 'project');
    }
  };

  const scheduleEntry = (): void => {
    if (disposed) { return; }
    clearTimeout(entryTimer);
    entryTimer = setTimeout(updateEntry, 150);
  };
  const createProjectPanel = (project: Project, viewColumn = vscode.ViewColumn.Active, toolTab = false): vscode.WebviewPanel =>
    vscode.window.createWebviewPanel(toolTab ? 'studio.projectTool' : 'studio.project', projectDisplayName(project), { viewColumn, preserveFocus: false }, { enableScripts: true, retainContextWhenHidden: true });
  const trackProjectOpening = (key: string, panel: vscode.WebviewPanel, ready: Promise<AssistantConversation>): Promise<AssistantConversation> => {
    const pending = { panel, ready };
    opening.set(key, pending);
    const clear = () => { if (opening.get(key) === pending) opening.delete(key); };
    const listener = panel.onDidDispose(clear);
    return ready.finally(() => { listener.dispose(); clear(); });
  };
  const createWorkspace = async (project: Project, restored?: vscode.WebviewPanel, sidebar?: vscode.WebviewView, viewColumn = vscode.ViewColumn.Active, signal?: AbortSignal, toolTab = false, conversationView?: 'new' | 'restore', conversationId?: string, previous?: Promise<void>, chatPreview?: BotChatPreview, explicitConversation = true, initialRunId?: string): Promise<AssistantConversation> => {
    signal?.throwIfAborted();
    if (!projectAvailable(project)) { restored?.dispose(); throw new Error('Workflow workspace is unavailable.'); }
    const panel = sidebar ?? restored ?? createProjectPanel(project, viewColumn, toolTab);
    const folderSidebar = !!project.folderBot && !!sidebar && !sidebar.viewType.startsWith('studio.launchpad');
    const loadingLabel = !sidebar || folderSidebar ? t('Loading project...') : undefined;
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    let finishStarting!: () => void;
    startingDone.set(controller, new Promise<void>(resolve => { finishStarting = resolve; }));
    starting.set(controller, project);
    let panelClosed = false;
    const panelDisposed = () => { panelClosed = true; controller.abort(); };
    const disposedPanel = panel.onDidDispose(panelDisposed);
    // Shared account restoration and catalog reads can continue after this tab is closed.
    const waitForStartup = async <T>(value: T | PromiseLike<T>): Promise<T> => {
      controller.signal.throwIfAborted();
      let cancel!: () => void;
      const cancelled = new Promise<never>((_resolve, reject) => {
        cancel = () => reject(controller.signal.reason);
        controller.signal.addEventListener('abort', cancel, { once: true });
      });
      try { return await Promise.race([value, cancelled]); }
      finally { controller.signal.removeEventListener('abort', cancel); }
    };
    let scopeListener: vscode.Disposable | undefined;
    let session: WebSession;
    let sources: ProjectProcessSources;
    let assistantSelectionKey: string | undefined;
    const initialResourceEpoch = resourceEpoch;
    try {
      if ('reveal' in panel && loadingLabel) {
        panel.title = projectDisplayName(project);
        panel.iconPath = vscode.Uri.parse(entryAvatar(project, appearance(project)));
        panel.webview.html = projectOpeningHtml(loadingLabel, vscode.env.language, globalThis.crypto.randomUUID());
      }
      await waitForStartup(previous ?? settling.get(projectWindowKey(project)));
      await waitForStartup(account.waitForWorkspaceAccount?.());
      controller.signal.throwIfAborted();
      const scope = account.workspace?.();
      scopeListener = account.onDidChange?.(() => { if (account.workspace?.() !== scope) controller.abort(); });
      const assistantEntry = sidebar && assistantEntries.get(sidebar);
      if (assistantEntry && project.assistant) {
        const folder = assistantEntry.hasFolder ? project.assistant.workdir : undefined;
        assistantSelectionKey = 'studio.assistantConversation:' + JSON.stringify([scope?.owner ?? 'local', assistantEntry.entry, folder]);
      }
      const resourceProjects = [...new Set([...provider.projects.map(project => project.folderPath), ...await waitForStartup(resourceProjectDirectories(context, launcher.readLocalProjectId, !scope))])];
      controller.signal.throwIfAborted();
      sources = [project.folderPath, ...resourceProjects];
      assertNotUpgrading(sources);
      startingSources.set(controller, sources);
      // steamharness assistant protocol and host sharing follow the project scope, including editor tabs.
      const start = () => launcher.start(project, project.assistant ? 'assistant' : 'editor', controller.signal, {
        resourceProjects, embedded: true,
        watchForeground: update => {
          const panelForeground = () => update(vscode.window?.state?.focused === true && panel.visible && (!('reveal' in panel) || panel.active));
          const windowState = vscode.window?.onDidChangeWindowState?.(panelForeground);
          const panelState = 'reveal' in panel ? panel.onDidChangeViewState(panelForeground) : panel.onDidChangeVisibility?.(panelForeground);
          panelForeground();
          return { dispose: () => { panelState?.dispose(); windowState?.dispose(); } };
        },
      });
      session = await (sidebar && !sidebar.viewType.startsWith('studio.launchpad') ? vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: t("Starting SteamHarness Web") }, start) : start());
      if (controller.signal.aborted || !projectAvailable(project)) {
        await session.close(); controller.signal.throwIfAborted(); throw new Error('Workflow workspace has closed.');
      }
    } catch (error) {
      const failure = controller.signal.aborted ? controller.signal.reason : error;
      if ('reveal' in panel && !panelClosed) panel.dispose();
      throw failure;
    } finally { scopeListener?.dispose(); signal?.removeEventListener('abort', abort); starting.delete(controller); startingSources.delete(controller); startingDone.delete(controller); finishStarting(); disposedPanel.dispose(); }
    sessions.add(session);
    sessionSources.set(session, sources);
    sessionScopes.set(session, account.workspace?.());
    if (initialResourceEpoch !== resourceEpoch) void refreshResources().catch(error => output.appendLine(String(error)));
    const listeners: vscode.Disposable[] = [];
    let frameReady!: () => void;
    const ready = new Promise<void>(resolve => { frameReady = resolve; });
    let closed = false;
    let preview: Awaited<ReturnType<NonNullable<Launcher['previewWeb']>>> | undefined;
    let adapterPort: number | undefined;
    let previewRevision = 0, retiredPreview = Promise.resolve();
    const retirePreview = () => {
      previewRevision++;
      if (preview) { retiredPreview = preview.dispose(); preview = undefined; }
      return retiredPreview;
    };
    const mountPreview = async () => {
      if (!launcher.previewWeb) return;
      const revision = ++previewRevision;
      await retiredPreview;
      if (session.ready.studioPreviewProtocolVersion !== 1) throw new Error(t("Update this project's SteamHarness CLI to run it in Studio Web."));
      const source = new URL(session.ready.url);
      if (adapterPort) source.port = String(adapterPort);
      const mounted = await launcher.previewWeb(source.href, 'project', session.botCredentialPreviewKey);
      if (closed || revision !== previewRevision) { await mounted.dispose(); throw new Error(t('The project is no longer open.')); }
      return preview = mounted;
    };
    const close = (): Promise<void> => {
      if (closed) { return session.closed; }
      closed = true; sessions.delete(session); sessionSources.delete(session); sessionStops.delete(session);
      if ('reveal' in panel) { workspaces.delete(panel); }
      for (const listener of listeners.splice(0)) { listener.dispose(); }
      const stopping = launcher.previewWeb ? retirePreview().finally(() => session.close()) : session.close();
      const settled = stopping.finally(() => { if (settling.get(projectWindowKey(project)) === settled) { settling.delete(projectWindowKey(project)); } });
      settling.set(projectWindowKey(project), settled); updateEntry(); return settled;
    };
    sessionStops.set(session, async () => { await close(); if ('reveal' in panel) { panel.dispose(); } });
    listeners.push(panel.onDidDispose(() => { panelDisposed(); void close().catch(error => output.appendLine(`Closing project: ${String(error)}`)); }));
    // Explicit host retirement (e.g. sign-out) is not a recoverable CLI exit.
    void session.closed.then(() => {
      if (closed) return;
      // Sidebar providers own their loading and stopped states.
      if ('reveal' in panel) { panel.dispose(); }
      void close().catch(error => output.appendLine(`Closing project: ${String(error)}`));
    });
    try {
      const localAddress = new URL(session.ready.url);
      const botChats = sidebar?.viewType === 'studio.launchpadBotChat';
      const workflowWorkbench = sidebar?.viewType === 'studio.launchpadProjectRuns';
      const kanbanLaunch = project.projectType === 'kanban' && !project.builtin && (!sidebar || sidebar.viewType === 'studio.launchpadKanban');
      const legacyKanban = kanbanLaunch && session.ready.studioKanbanLaunchVersion === undefined
        && session.ready.studioDetachProtocolVersion === 1 && session.ready.projectAppearanceProtocolVersion === 3
        && !project.entries.some(entry => entry.entryId === project.entryId && entry.webApp);
      const workbenchVersion = workflowWorkbench ? session.ready.studioProjectWorkbenchVersion : session.ready.studioBotChatsVersion;
      // Early v1 Workflow pages can select runs by ID but cannot return to the form from Studio.
      const needsRunForm = workflowWorkbench && workbenchVersion === 1 && session.ready.studioProjectWorkbenchNewRun !== true;
      if (legacyKanban && launcher.startLegacyLocalFrame) {
        const adapter = await launcher.startLegacyLocalFrame(new URL(localAddress), { hideAccount: false, projectAppearance: false, kanban: project });
        if (closed) { adapter.dispose(); throw new Error('Workflow workspace has closed.'); }
        listeners.push(adapter, panel.webview.onDidReceiveMessage(message => {
          if (message?.type === 'workflow-kanban') adapter.setBoardRunning?.(message.phase === 'running');
        }));
        adapterPort = adapter.port; localAddress.port = String(adapterPort);
      } else if ((botChats || workflowWorkbench) && (workbenchVersion !== 1 || needsRunForm)) {
        const ready = session.ready;
        const legacy = workbenchVersion === undefined && ['0.2.20', '0.2.21'].includes(ready.installedCliVersion ?? '');
        if (!launcher.startLegacyLocalFrame || !(legacy || needsRunForm) || ready.studioDetachProtocolVersion !== 1
          || ready.projectAppearanceProtocolVersion !== 3) throw new ChatUpgradeRequired();
        const adapter = await launcher.startLegacyLocalFrame(new URL(localAddress), { hideAccount: false, projectAppearance: false, botChat: botChats, workflowWorkbench });
        if (closed) { adapter.dispose(); throw new Error('Workflow workspace has closed.'); }
        listeners.push(adapter);
        adapterPort = adapter.port; localAddress.port = String(adapterPort);
      }
      const initialPreview = await mountPreview();
      const hideLegacyAccount = !account.platform && session.ready.systemAiConnectionProtocolVersion !== 2;
      const legacyAppearance = usesProjectIdentity(project) && (session.ready.projectAppearanceProtocolVersion ?? 0) < 3;
      if (!preview && launcher.startLegacyLocalFrame && (hideLegacyAccount || legacyAppearance)) {
        const legacy = await launcher.startLegacyLocalFrame(localAddress, { hideAccount: hideLegacyAccount, projectAppearance: legacyAppearance });
        if (closed) { legacy.dispose(); throw new Error('Workflow workspace has closed.'); }
        listeners.push(legacy);
        localAddress.port = String(legacy.port);
      }
      let address = initialPreview?.url ?? new URL((await vscode.env.asExternalUri(vscode.Uri.parse(localAddress.href))).toString());
      address.hash = new URL(session.ready.url).hash;
      signal?.throwIfAborted();
      if (closed || !projectAvailable(project)) { await close(); throw new Error('Workflow workspace has closed.'); }
      panel.webview.options = { enableScripts: true, localResourceRoots: [], ...(preview ? {} : { portMapping: [{ webviewPort: Number(localAddress.port), extensionHostPort: Number(localAddress.port) }] }) };
      const assistantTool = sidebar?.viewType === 'studio.tool.assistant' ? sidebar : undefined;
      // The same folder can have several assistant tabs with different active conversations.
      const traceProject = assistantTool ? { ...project, uri: `studio-assistant-tool:${globalThis.crypto.randomUUID()}` } : project;
      const bindTrace = () => trace.bind(traceProject, session.ready.traceProtocolVersion, panel.webview,
        session.readModelRequest ? target => session.readModelRequest!(project.entryId, target) : undefined,
        assistantTool && { openTrace: key => toolInstances.openTrace(key), revealSource: () => assistantTool.show(false) });
      let traceBinding = bindTrace();
      const clipboardBinding = bindProjectClipboard(panel.webview);
      const workingDirectory = vscode.Uri.file(project.folderBot?.directory ?? project.assistant?.workdir ?? project.folderPath);
      const usageBinding = bindProjectUsage(panel.webview, {
        uri: project.folderBot ? project.uri : workingDirectory.toString(),
        identity: [project.id, project.distribution].join(':'), managed: !!project.folderBot,
      }, () => !closed && projectAvailable(project), launcher.readProjectUsage,
      launcher.openWebProjectCredentials && project.projectType === 'bot' && !project.folderBot?.background ? signal => launcher.openWebProjectCredentials!(project, signal)
        .catch(() => { if (!signal.aborted) void vscode.window.showWarningMessage(t('Could not open credential management. Check workspace trust and browser storage, then try again.')); }) : undefined);
      const pickerBinding = bindProjectPathPicker(panel.webview, workingDirectory);
      const localFilePaths = !vscode.env.remoteName && !launcher.previewWeb;
      const pathOpenBinding = bindProjectPathOpen(panel.webview, workingDirectory, localFilePaths && vscode.env.uiKind === vscode.UIKind.Desktop, chatPreview);
      const browserOpenBinding = bindProjectBrowserOpen(panel.webview, chatPreview);
      const downloadBinding = bindProjectDownload(launcher.downloadDirectory ? vscode.Uri.file(launcher.downloadDirectory) : undefined);
      const fileIconsBinding = fileIcons.bind(panel.webview);
      const resourceBinding = bindProjectResourceCards(panel.webview, () => session.ready.url, async result => {
        if (closed || launcher.previewWeb && !preview) { throw new Error(t('Unable to open the resource.')); }
        await openCard(result, project, session, address, 'viewColumn' in panel ? panel.viewColumn : undefined, preview?.mount, chatPreview);
      });
      const currentDeclaration = () => usesProjectIdentity(project)
        ? provider.projects.find(item => item.uri === project.uri && item.id === project.id) ?? project : project;
      const resolveHostedEntry = async (entryId: string, isCurrent = () => !closed): Promise<Project> => {
        const current = currentDeclaration();
        if (!current.entries.some(entry => entry.entryId === entryId)) throw new Error('Unknown project entry.');
        if (!project.assistant && usesProjectIdentity(project)) {
          const target = await resolveProjectTab(vscode.Uri.parse(project.uri), entryId, chatPreview ? {id:project.id,current:()=>isCurrent() && projectAvailable(project)} : undefined);
          if (target.id !== project.id || target.uri !== project.uri || target.entryId !== entryId) throw new Error('Unknown project entry.');
          return target;
        }
        if (entryId === project.entryId) return project;
        if (!project.assistant) throw new Error('Unknown project entry.');
        const known = findProject(project.uri, entryId);
        if (known) return known;
        const inspected = await launcher.inspect([project.folderPath]);
        const descriptor = inspected.projects.find(entry => entry.id === project.id && entry.entryId === entryId);
        if (!descriptor) throw new Error(inspected.errors.join('\n') || 'Unknown project entry.');
        const target = { ...descriptor, uri: project.uri, assistant: project.assistant, requiresLogin: false };
        if (!closed) externalProjects.set(projectWindowKey(target), target);
        return target;
      };
      let entryRequest = 0;
      const openPresented = async (message: EntryNavigation & { workbench?: boolean }, current: () => boolean): Promise<void | 'cancelled'> => {
        if (!current()) return 'cancelled';
        if (project.folderBot || !projectAvailable(project)) throw new Error(t('Unable to open the resource.'));
        const target = await resolveHostedEntry(message.entryId, current).catch(error => {
          if (current()) throw error;
        });
        if (!target || !current()) return 'cancelled';
        const selection = entryNavigation(message, target.projectType);
        if (target.id !== project.id || target.uri !== project.uri || !projectAvailable(target)) throw new Error(t('Unable to open the resource.'));
        if (message.workbench && chatPreview) {
          await chatPreview({ kind: 'workbench', target: selection });
          return;
        }
        // Use the current frame's project tool part even when the tools dock is closed.
        const column = chatPreview ? await chatPreview({ kind: 'project' }) : vscode.ViewColumn.Beside;
        if (!current()) return 'cancelled';
        const key = JSON.stringify([projectWindowKey(project), projectWindowKey(target), column, selection.conversationId, selection.runId, selection.params]);
        const previous = entryPanels.get(key);
        const destination = previous?.panel ?? createProjectPanel(target, column, true);
        if (previous) {
          destination.reveal(destination.viewColumn ?? column);
        } else {
          destination.onDidDispose(() => {
            if (entryPanels.get(key)?.panel === destination) entryPanels.delete(key);
          });
        }
        // A reused tab shares its startup failure, but never another click's selection receipt.
        const confirmed = revealEntry(destination, selection, workspaces.get(destination)?.loaded === true);
        const startup = previous?.startup ?? createWorkspace(target, destination, undefined, column, undefined, true,
          selection.conversationId ? 'restore' : undefined, selection.conversationId, undefined, undefined, true, selection.runId);
        if (!previous) entryPanels.set(key, { panel: destination, startup });
        try {
          const [result] = await Promise.all([confirmed, startup]);
          return result;
        } catch (error) {
          if (!previous) destination.dispose();
          throw error;
        }
      };
      const openHostedEntry = (entryId: string, runId?: string, chatId?: string) => resolveHostedEntry(entryId).then(target => {
        if (runId !== undefined && (target.projectType !== 'workflow' || typeof runId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(runId))) throw new Error(t('Unable to open the resource.'));
        if (chatId !== undefined && (target.projectType !== 'bot' || !projectConversationId(chatId))) throw new Error(t('Unable to open the resource.'));
        if (!closed) return createWorkspace(target, undefined, undefined, undefined, undefined, true, chatId ? 'restore' : target.projectType === 'bot' ? 'new' : undefined, chatId, undefined, undefined, true, runId);
      });
      let remounting: Promise<void> | undefined;
      const remount = (): Promise<void> => {
        if (remounting) return remounting;
        if (closed || preview || !launcher.previewWeb) return Promise.resolve();
        return remounting = mountPreview().then(mounted => {
          if (mounted && !closed && preview === mounted) {
            address = mounted.url;
            renderFrame();
          }
        }).finally(() => { remounting = undefined; });
      };
      const reconnect = (message: Record<string, any>, webview: vscode.Webview) => {
        if (message.type !== 'workflow-reconnect' || message.version !== 1 || typeof message.requestId !== 'string' || message.requestId.length > 64) return false;
        void (session.reconnect?.() ?? Promise.resolve(false)).then(async () => {
          if (!closed) {
            await remount();
            const token = new URLSearchParams(new URL(session.ready.url).hash.slice(1)).get('session');
            await webview.postMessage({ type: 'workflow-host', recovery: { requestId: message.requestId, ...(token ? { token } : {}) } });
          }
        }).catch(error => {
          output.appendLine(`SteamHarness Web recovery: ${String(error)}`);
          if (!closed) void webview.postMessage({ type: 'workflow-host', recovery: { requestId: message.requestId, error: String((error as Error).message) } });
        });
        return true;
      };
      let checkingStoreUpdate = false;
      let requestingStoreUpdate = false;
      let storeVersion: string | undefined;
      let storeUpgradeStatus: StoreUpgradeStatus | undefined;
      let upgradePoll: ReturnType<typeof setInterval> | undefined;
      let pollingUpgrade = false;
      let storeRequestRevision = 0;
      const storeTarget = { uri: project.uri };
      const publishUpgrade = () => {
        if (!closed) return panel.webview.postMessage({ type: 'workflow-host', storeUpdate: {
          version: storeUpgradeStatus?.version ?? storeVersion ?? null,
          phase: storeUpgradeStatus?.phase,
          busy: !!storeUpgradeStatus,
        } });
      };
      const pollUpgrade = async () => {
        if (pollingUpgrade || closed || (!requestingStoreUpdate && !storeUpgradeStatus)) return;
        pollingUpgrade = true;
        const revision = storeRequestRevision;
        try {
          const status = await vscode.commands.executeCommand<StoreUpgradeStatus>('studio.internalGetStoreProjectUpgradeStatus', storeTarget);
          if (revision !== storeRequestRevision || (!status && requestingStoreUpdate)) return;
          if (status?.phase === 'ready' && storeUpgradeStatus?.phase === 'confirming') return;
          if (status?.phase === storeUpgradeStatus?.phase && status?.version === storeUpgradeStatus?.version) return;
          storeUpgradeStatus = status;
          if (!status) {
            clearInterval(upgradePoll);
            upgradePoll = undefined;
            void publishStoreUpdate();
          } else { await publishUpgrade(); }
        } catch { /* Older Studio hosts have only the upgrade command. */ }
        finally { pollingUpgrade = false; }
      };
      const publishStoreUpdate = async () => {
        if (checkingStoreUpdate || closed || project.assistant || !project.uri.startsWith('file:')) return;
        checkingStoreUpdate = true;
        try {
          const revision = storeRequestRevision;
          const [version, status] = await Promise.all([
            vscode.commands.executeCommand<string>('studio.internalGetStoreProjectUpdate', storeTarget),
            vscode.commands.executeCommand<StoreUpgradeStatus>('studio.internalGetStoreProjectUpgradeStatus', storeTarget).then(value => value, () => undefined),
          ]);
          if (closed || revision !== storeRequestRevision) return;
          storeVersion = version;
          if (!requestingStoreUpdate && !storeUpgradeStatus) storeUpgradeStatus = status;
          await publishUpgrade();
        } catch { /* Store upgrades are available in local Studio hosts. */ }
        finally { checkingStoreUpdate = false; }
      };
      const storeUpdateTimer = setInterval(() => { if (panel.visible) void publishStoreUpdate(); }, 60_000);
      listeners.push({ dispose: () => { clearInterval(storeUpdateTimer); clearInterval(upgradePoll); } });
      const showViewer = account.platform && project.projectType === 'bot';
      let lastViewer: ReturnType<typeof conversationViewer> | undefined;
      const publishViewer = (force = false) => {
        if (!showViewer || closed || !frameLoaded) return;
        const viewer = conversationViewer(account.getState());
        if (!force && lastViewer?.signedIn === viewer.signedIn && lastViewer.avatarUrl === viewer.avatarUrl) return;
        lastViewer = viewer;
        void panel.webview.postMessage({ type: 'workflow-host', studioViewer: viewer });
      };
      const workbenchGit = botChats ? bindWorkbenchGit(session, project.entryId, panel.webview,
        () => !closed && panel.visible && projectAvailable(project)) : undefined;
      if (showViewer) listeners.push(account.onDidChange(() => publishViewer()));
      listeners.push({ dispose: () => traceBinding.dispose() }, clipboardBinding, pickerBinding, pathOpenBinding, browserOpenBinding, downloadBinding, fileIconsBinding, resourceBinding, usageBinding, panel.webview.onDidReceiveMessage(message => {
        if (message?.type === 'workflow-navigation') {
          if (assistantSelectionKey && message.version === 1 && message.create === false && projectConversationId(message.id) && !closed && panel.visible
            && projectAvailable(project) && sessionScopes.get(session) === account.workspace?.() && context.globalState.get(assistantSelectionKey) !== message.id) {
            void Promise.resolve(context.globalState.update(assistantSelectionKey, message.id))
              .catch(error => output.appendLine(`Remember assistant conversation: ${String(error)}`));
          }
          return;
        }
        if (message?.type === 'workflow-git-action') { void workbenchGit?.(message); return; }
        if (message?.type === 'workflow-store-update' && message.version === 1) {
          if (!closed && panel.visible && !project.assistant && project.uri.startsWith('file:')) {
            if (message.install === true && storeUpgradeStatus?.phase === 'ready') {
              storeRequestRevision++;
              storeUpgradeStatus = { ...storeUpgradeStatus, phase: 'confirming' };
              void publishUpgrade();
              void vscode.commands.executeCommand('studio.upgradeStoreInstallation', { ...storeTarget, install: true }).then(undefined, () => undefined);
              if (!upgradePoll) upgradePoll = setInterval(() => { void pollUpgrade(); }, 500);
            } else if (message.apply === true && !requestingStoreUpdate && !storeUpgradeStatus) {
              storeRequestRevision++;
              requestingStoreUpdate = true;
              storeUpgradeStatus = { phase: 'downloading' };
              void publishUpgrade();
              if (!upgradePoll) upgradePoll = setInterval(() => { void pollUpgrade(); }, 500);
              void Promise.resolve(vscode.commands.executeCommand('studio.upgradeStoreInstallation', {
                ...storeTarget, waitForInstall: message.progress === true,
              })).then(applied => {
                if (applied === true) storeVersion = undefined;
              }, () => undefined).finally(() => {
                clearInterval(upgradePoll);
                upgradePoll = undefined;
                storeRequestRevision++;
                requestingStoreUpdate = false;
                storeUpgradeStatus = undefined;
                void publishUpgrade();
                void publishStoreUpdate();
              });
            } else if (requestingStoreUpdate) { void publishUpgrade(); }
            else { void publishStoreUpdate(); }
          }
          return;
        }
        if (usageBinding.receive(message)) return;
        if (reconnect(message ?? {}, panel.webview)) return;
        if (account.platform && message?.type === 'workflow-server-project' && message.version === 1 && typeof message.projectId === 'string' && typeof message.requestId === 'string' && message.requestId.length <= 128) {
          const open = async () => {
            // One-click creation can replace the local ID while this tab stays open.
            const current = message.projectId === project.id || project.assistant ? project : await resolveProjectTab(vscode.Uri.parse(project.uri), project.entryId);
            if (closed || message.projectId !== current.id) throw new Error(t('This project entry is no longer available. Refresh the project windows and try again.'));
            await account.openServerPage(`/detail/${encodeURIComponent(current.id)}`);
          };
          void open().then(() => {
            if (!closed) void panel.webview.postMessage({ type: 'workflow-host', serverProjectOpened: { version: 1, requestId: message.requestId } });
          }).catch(error => {
            if (!closed) void panel.webview.postMessage({ type: 'workflow-host', serverProjectOpened: { version: 1, requestId: message.requestId, error: error instanceof Error ? error.message : String(error) } });
          });
          return;
        }
        if (message?.type === 'workflow-open-entry' && message.version === 1 && message.projectId === project.id && typeof message.entryId === 'string') {
          if (message.requestId !== undefined) {
            const request = ++entryRequest;
            const current = () => !closed && panel.visible && request === entryRequest;
            const respond = (result: { cancelled?: true; error?: string }) => {
              if (closed) return;
              const status = request === entryRequest ? result : { cancelled: true };
              void panel.webview.postMessage({ type: 'workflow-host', entryOpened: { requestId: message.requestId, ...status } });
            };
            void openPresented(message, current).then(
              result => respond(result === 'cancelled' ? { cancelled: true } : {}),
              error => respond(error instanceof Error && error.name === 'AbortError'
                ? { cancelled: true } : { error: error instanceof Error ? error.message : t('Unable to open the resource.') })
            );
            return;
          }
          void openHostedEntry(message.entryId,message.runId,message.conversationId).catch(error => {
            if (error instanceof Error && error.name === 'AbortError') return;
            output.appendLine(`Project window: ${String(error)}`);
            if (!closed) void vscode.window.showErrorMessage(t('Unable to open the project window: {0}', error instanceof Error ? error.message : String(error)));
          });
          return;
        }
        if (message?.type === 'workflow-window-menu' && message.version === 1) {
          if (!closed && 'viewType' in panel && panel.viewType === 'studio.project' && panel.visible && windowChrome.active && windowChrome.projectUri === project.uri) {
            void vscode.commands.executeCommand('studio.internalProjectMenuWidth', project.uri, message.menuWidth);
          }
          return;
        }
        if (message?.type === 'workflow-frame-ready') {
          if (panel.visible && vscode.window?.state?.focused) session.focus?.();
          if ('viewType' in panel && panel.viewType === 'studio.project' && panel.visible) {
            void vscode.commands.executeCommand('studio.internalProjectMenuWidth', project.uri);
          }
          void publishStoreUpdate();
          usageBinding.clear();
          frameLoaded = true;
          if (pendingConversation) {
            const { id, turnId } = pendingConversation;
            pendingConversation = undefined;
            openConversation(id, turnId);
          }
          checkWelcomePack();
          publishViewer(true);
          if (botPanelPending) openBotPanel(botPanelPending);
          const entry = 'reveal' in panel ? workspaces.get(panel) : undefined;
          if (entry?.close === close) { entry.loaded = true; }
          if (chatPreview) void panel.webview.postMessage({type:'workflow-host',entryWorkbench:true});
          frameReady(); updateEntry();
          void vscode.commands.executeCommand<ProjectWindowChrome>('studio.internalGetWindowChrome').then(chrome => {
            if (!closed && chrome && chrome.revision >= windowChrome.revision) { windowChrome = chrome; syncWindowChrome(); }
          }, () => undefined);
        }

        if (message?.type === 'workflow-user-settings' && message.version === 1) {
          // AssistantViewProvider handles its own sidebar. Workbench projects share the panel route.
          if (closed || !panel.visible || (sidebar && project.assistant && !chatPreview)) return;
          if (message.key === 'agent.model' && session.ready.projectAuthorizationProtocolVersion !== 1) {
            void vscode.window.showWarningMessage(t('Update the project CLI to use Studio account or model access.'));
          }
          void openProjectUserSettings(message).catch(error => output.appendLine(`User settings: ${String(error)}`));
          return;
        }
        if (message?.type === 'workflow-workspace-folder' && message.version === 1 && project.projectType === 'bot'
          && typeof message.requestId === 'string' && message.requestId.length <= 128) {
          void vscode.window.showOpenDialog({
            title: t('Import Project'), openLabel: t('Import'),
            canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
          }).then(selected => {
            const folder = selected?.[0];
            if (!folder) return;
            void (async () => {
              const owner = account.workspace?.()?.owner ?? null;
              const uri = folder.toString();
              const label = folder.fsPath.split(/[\\/]/).filter(Boolean).at(-1) || folder.fsPath;
              const persisted = owner
                ? await Promise.resolve(vscode.commands.executeCommand<boolean>('studio.internalEditWorkspaceHistory', owner, 'import', [uri])).catch(() => false)
                : await Promise.resolve(vscode.commands.executeCommand('_workbench.addToRecentlyOpened', { type: 'folder', uri: folder, label })).then(() => true, () => false);
              let imported = await Promise.resolve(vscode.commands.executeCommand<boolean>('studio.internalAddToWorkbench', owner, uri, false)).catch(() => false);
              if (!imported && persisted) {
                imported = true;
                await Promise.resolve(vscode.commands.executeCommand('studio.refreshProjects')).catch(() => undefined);
              }
              if (!imported) throw new Error(t('Could not import the selected folder into the Workbench.'));
              await refreshResources().catch(() => undefined);
              if (!closed) void panel.webview.postMessage({ type: 'workflow-host', workspaceFolder: {
                version: 1, requestId: message.requestId, path: folder.fsPath,
              } });
            })().catch(error => {
              if (!closed) void panel.webview.postMessage({ type: 'workflow-host', workspaceFolder: {
                version: 1, requestId: message.requestId, error: error instanceof Error ? error.message : String(error),
              } });
            });
          }, error => {
            if (!closed) void panel.webview.postMessage({ type: 'workflow-host', workspaceFolder: {
              version: 1, requestId: message.requestId, error: error instanceof Error ? error.message : String(error),
            } });
          });
          return;
        }
        if (message?.type === 'workflow-new-project' && message.version === 1 && project.projectType === 'bot') {
          void Promise.resolve(vscode.commands.executeCommand('studio.createProject', 'starter')).catch((error: unknown) =>
            output.appendLine(`Create project from Bot folder picker: ${String(error)}`));
          return;
        }
        if (account.platform && message?.type === 'workflow-account' && message.version === 1) { account.open(); }
        else if (!clipboardBinding.receive(message) && !resourceBinding.receive(message) && !pickerBinding.receive(message) && !pathOpenBinding.receive(message) && !browserOpenBinding.receive(message) && !downloadBinding.receive(message) && !fileIconsBinding.receive(message)) {
          if (message?.type === 'workflow-trace' && (message.kind === 'entry' || message.kind === 'open') &&
            (closed || !panel.visible || !projectAvailable(project))) return;
          traceBinding.receive(message);
        }
      }));
      const rememberedConversation = assistantSelectionKey && context.globalState.get(assistantSelectionKey);
      let selection: ConversationSelection | undefined = conversationId
        ? { id: conversationId, revision: globalThis.crypto.randomUUID(), ...(toolTab && conversationView === 'restore' && { entry: true }), ...(explicitConversation === false && { linked: false }) }
        : projectConversationId(rememberedConversation) ? { id: rememberedConversation, revision: globalThis.crypto.randomUUID(), resume: true } : undefined;
      let frameLoaded = false, botPanelPending: BotManagementPanel | undefined;
      const botVisible = () => !closed && frameLoaded && panel.visible && project.projectType === 'bot';
      const checkWelcomePack = () => {
        if (botVisible() && vscode.window.state?.focused) void account.welcomePack?.prompt(botVisible);
      };
      if (account.platform && project.projectType === 'bot') {
        listeners.push(account.onDidChange(checkWelcomePack), vscode.window.onDidChangeWindowState(checkWelcomePack));
      }
      const openBotPanel = (target: BotManagementPanel) => {
        if (closed || project.projectType !== 'bot' || launcher.previewWeb || vscode.env.remoteName) return;
        const artifacts = target === 'artifacts';
        if ((artifacts ? session.ready.botArtifactProtocolVersion : session.ready.botMemoryProtocolVersion) !== 1) {
          botPanelPending = undefined;
          void vscode.window.showWarningMessage(artifacts ? t('Update the project CLI to open the Bot artifact library.') : t('Update the project CLI to manage Bot memory.'));
          return;
        }
        botPanelPending = frameLoaded ? undefined : target;
        if (frameLoaded) void panel.webview.postMessage({ type: 'workflow-host', ...(artifacts ? { openBotArtifacts: true } : { openBotMemory: true }) });
      };
      let previousAppearance: WindowAppearance | undefined;
      const readAppearance = (): WindowAppearance | undefined => {
        if (!usesProjectIdentity(project)) return;
        const current = currentDeclaration();
        return { ...appearance(current), catalog: projectEntryCatalog(current, provider.projects) };
      };
      listeners.push(appearanceChanges.event(() => {
        const next = readAppearance();
        if (!next || previousAppearance && next.name === previousAppearance.name && next.avatarUrl === previousAppearance.avatarUrl
          && next.published === previousAppearance.published && next.developerName === previousAppearance.developerName && next.distribution === previousAppearance.distribution
          && next.listingStatus === previousAppearance.listingStatus && next.storeImported === previousAppearance.storeImported
          && JSON.stringify(next.catalog) === JSON.stringify(previousAppearance.catalog)) return;
        previousAppearance = next;
        if ('reveal' in panel) panel.iconPath = vscode.Uri.parse(entryAvatar(project, next));
        void panel.webview.postMessage({ type: 'workflow-host', projectAppearance: next, entryWindowVersion: 1 });
      }));
      const renderFrame = () => {
        previousAppearance = readAppearance();
        frameLoaded = false;
        const initialChrome = sidebar?.viewType.startsWith('studio.launchpad')
          ? { active: true, height: 52, left: 0, right: 36, revision: 0, toolsOnly: true }
          : chromeFor(project.uri, panel);
        panel.webview.html = projectFrameHtml(address.href, projectDisplayName(project), project.uri, theme(), globalThis.crypto.randomUUID().replace(/-/g, ''), vscode.env.language, initialChrome, conversationView, false, account.platform, !launcher.previewWeb, selection, { contextMenuId: webviewContextMenuId(context, panel), botChats, workflowWorkbench, kanbanLaunch: legacyKanban && adapterPort ? 'legacy' : kanbanLaunch, projectDetails: usageBinding.frame(), projectAppearance: previousAppearance, isolateLegacyAppearance: !preview && !!launcher.startLegacyLocalFrame && session.ready.projectAppearanceProtocolVersion === 1, localFilePaths, attachmentPreview: true, loadingLabel, rememberConversation: !!assistantSelectionKey, ...(initialRunId && {showScheduledRun:initialRunId}) });
      };
      let pendingConversation: { id: string; turnId?: string } | undefined;
      const openConversation = (id: string, turnId?: string) => {
        if (closed || project.projectType !== 'bot' || !projectConversationId(id)) return;
        if (session.ready.studioBotChatsVersion === 1 && (frameLoaded || turnId)) {
          if (!frameLoaded) { pendingConversation = { id, turnId }; return; }
          void panel.webview.postMessage({ type: 'workflow-host', revealConversation: id,
            ...(projectConversationId(turnId) && { entryNavigation: { requestId: globalThis.crypto.randomUUID(),
              projectId: project.id, entryId: project.entryId, conversationId: id, turnId } }) });
          return;
        }
        selection = { id, revision: globalThis.crypto.randomUUID() };
        renderFrame();
      };
      renderFrame();
      if ('reveal' in panel) {
        workspaces.set(panel, { panel, project, session, running: true, loaded: false, ready, close, openConversation, openBotPanel });
        let wasVisible = panel.visible;
        listeners.push(panel.onDidChangeViewState(() => {
          if (panel.visible && vscode.window?.state?.focused) session.focus?.();
          checkWelcomePack();
          if (wasVisible !== panel.visible && windowChrome.active && panel.viewType === 'studio.project') {
            syncPanelChrome(panel, project.uri);
          }
          wasVisible = panel.visible;
          scheduleEntry();
        }));
      } else if (typeof panel.onDidChangeVisibility === 'function') {
        listeners.push(panel.onDidChangeVisibility(() => {
          if (panel.visible && vscode.window?.state?.focused) session.focus?.();
          checkWelcomePack();
        }));
      }
      if (session.onReconnect) listeners.push(session.onReconnect(() => {
        if (closed) return;
        traceBinding.dispose(); traceBinding = bindTrace();
        const entry = 'reveal' in panel ? workspaces.get(panel) : undefined;
        if (entry?.close === close) entry.running = true;
        if (launcher.previewWeb) void remount().catch(error => output.appendLine(`SteamHarness Web recovery: ${String(error)}`));
        else {
          const token = new URLSearchParams(new URL(session.ready.url).hash.slice(1)).get('session');
          void panel.webview.postMessage({ type: 'workflow-host', recovery: { ...(token ? { token } : {}) } });
        }
        updateEntry();
      }));
      listeners.push(vscode.window.onDidChangeActiveColorTheme(() => void panel.webview.postMessage({ type: 'workflow-host', theme: theme() })),
        session.onExit(exit => {
          void retirePreview();
          traceBinding.dispose();
          if (!closed) {
            const entry = 'reveal' in panel ? workspaces.get(panel) : undefined;
            if (entry?.close === close) { entry.running = false; }
            updateEntry();
            output.appendLine(`SteamHarness Web stopped: ${project.name}${exit ? `; code=${exit.code}; signal=${exit.signal}` : ''}`);
            if (exit?.stderr) output.appendLine(exit.stderr);
          }
        }));
      if (folderSidebar) {
        // Keep the sidebar's pending selection queued until the webview actually replaces its status page.
        const loaded = Promise.race([ready.then(() => true), session.closed.then(() => false)]);
        signal?.throwIfAborted();
        signal?.addEventListener('abort', abort, { once: true });
        const waitForFrame = async (ms: number) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); });
          try { return await waitForStartup(Promise.race([loaded, timeout])); }
          finally { clearTimeout(timer); }
        };
        try {
          if (!await waitForFrame(5_000) && !closed) {
            // A missed webview handoff only needs a fresh document, not another project process.
            renderFrame();
            await waitForFrame(15_000);
          }
          if (closed || !frameLoaded) throw new Error(t('The project entry could not be opened.'));
        } finally { signal?.removeEventListener('abort', abort); }
      }
      output.appendLine(`SteamHarness Web: ${projectDisplayName(project)}${session.ready.runtime ? `; Core ${session.ready.runtime.harnessVersion}; ${session.ready.runtime.harnessPath}` : ''}`);
      updateEntry(); return { dispose: close, closed: session.closed, openConversation, openBotPanel };
    } catch (error) {
      const failure = controller.signal.aborted ? controller.signal.reason : error;
      await close().catch(error => output.appendLine(`Closing project: ${String(error)}`));
      if ('reveal' in panel && !panelClosed) panel.dispose();
      throw failure;
    }
  };
  const revealProject = (panel: vscode.WebviewPanel, viewColumn?: vscode.ViewColumn, signal?: AbortSignal, reveal = true): Promise<void> => {
    if (!signal) { if (reveal) { panel.reveal(viewColumn); } return Promise.resolve(); }
    signal.throwIfAborted();
    if (panel.active && (viewColumn === undefined || panel.viewColumn === viewColumn)) { return Promise.resolve(); }
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: unknown): void => {
        clearTimeout(timeout); changed.dispose(); closed.dispose(); signal.removeEventListener('abort', aborted);
        if (error) { reject(error); } else { resolve(); }
      };
      const check = (): void => { if (panel.active && (viewColumn === undefined || panel.viewColumn === viewColumn)) { finish(); } };
      const aborted = (): void => finish(signal.reason);
      const changed = panel.onDidChangeViewState(check);
      const closed = panel.onDidDispose(() => finish(new Error(t('The project is no longer open.'))));
      const timeout = setTimeout(() => finish(new Error(t('The project view did not finish loading. Try again.'))), 20_000);
      signal.addEventListener('abort', aborted, { once: true });
      if (reveal) { panel.reveal(viewColumn); }
      check();
    });
  };
  const openProject = async (target?: Project, viewColumn?: vscode.ViewColumn, signal?: AbortSignal, toolTab = false, conversationId?: string, botPanel?: BotManagementPanel): Promise<void> => {
    const primary = viewColumn === vscode.ViewColumn.One && !toolTab;
    signal?.throwIfAborted();
    const selected = target?.releasePreview ? target : target?.builtin === 'analysis' ? target : target?.uri ? findProject(target.uri, target.entryId) : currentProject();
    if (!selected) { return; }
    assertNotUpgrading([selected.folderPath]);
    const key = projectWindowKey(selected);
    const pending = opening.get(key);
    if (pending) {
      if ((!primary || pending.panel.viewType === 'studio.project') && (!pending.panel.active || viewColumn !== undefined && pending.panel.viewColumn !== viewColumn)) {
        pending.panel.reveal(viewColumn);
      }
      try { await pending.ready; }
      catch (error) {
        signal?.throwIfAborted();
        if (!signal) return; // The original request owns startup errors.
        // A new mode request may arrive while its canceled startup is still settling.
        if (!(error instanceof Error) || error.name !== 'AbortError') { throw error; }
      }
      signal?.throwIfAborted();
    }
    const existing = findWorkspace(selected, primary);
    if (existing?.running) {
      if (conversationId) existing.openConversation(conversationId);
      if (botPanel) existing.openBotPanel(botPanel);
      if (signal || pending?.panel !== existing.panel) await revealProject(existing.panel, viewColumn, signal);
      return;
    }
    if (pending && !signal) return;
    if (!projectAvailable(selected)) throw new Error(t('The project entry has changed or is no longer available.'));
    const panel = existing?.panel ?? createProjectPanel(selected, viewColumn, toolTab);
    const previous = existing?.close();
    if (existing && (!panel.active || viewColumn !== undefined && panel.viewColumn !== viewColumn)) panel.reveal(viewColumn);
    try {
      const workspace = await trackProjectOpening(key, panel, createWorkspace(selected, panel, undefined, viewColumn, signal, toolTab, undefined, conversationId, previous));
      signal?.throwIfAborted();
      if (botPanel) workspace.openBotPanel?.(botPanel);
      if (signal) await revealProject(panel, viewColumn, signal, false);
    } catch (error) {
      if (!signal && error instanceof Error && error.name === 'AbortError') return;
      throw error;
    }
  };
  const openProjectWindow = async (target?: Project): Promise<void> => {
    if (!vscode.workspace.isTrusted) { throw new Error(t('Trust the current workspace first.')); }
    const project = [...provider.projects,...externalProjects.values(),...sidebarProjects].find(project => project.uri === target?.uri && project.id === target.id && project.entryId === target.entryId && projectAvailable(project));
    if (!project) { throw new Error(t('This project entry is no longer available. Refresh the project windows and try again.')); }
    try { await createWorkspace(project, undefined, undefined, undefined, undefined, true, project.projectType === 'bot' ? 'new' : undefined); }
    catch (error) { if (!(error instanceof Error) || error.name !== 'AbortError') throw error; }
  };
  const openCard = async (result: ResourceCardResult, owner: Project, session: WebSession, origin: URL, sourceColumn?: vscode.ViewColumn, mount?: string, chatPreview?: BotChatPreview): Promise<void> => {
    const { card, project } = result;
    if (result.action === 'open' || result.action === 'project') {
      if (card.kind === 'file' && project?.folderPath) {
        const root = vscode.Uri.file(project.folderBot?.directory ?? project.assistant?.workdir ?? project.folderPath);
        const uri = vscode.Uri.joinPath(root, card.target.filePath);
        if (chatPreview) await chatPreview({ kind: 'file', uri, view: documentPreviewView(uri.path, vscode.extensions) });
        else await vscode.window.showTextDocument(uri);
        return;
      }
      if (card.kind === 'browser') { await openBrowserLink(card.target.url, chatPreview); return; }
      if ((card.kind === 'project' && card.preview !== true || result.action === 'project') && project?.folderPath) {
        const workspaceProject = findProject(project.uri, project.entryId);
        if (workspaceProject) { await openProject(workspaceProject); }
        else { await openProjectFolder(vscode.Uri.parse(project.uri), () => !disposed); }
        return;
      }
    }
    const preview = result.action === 'window' && !chatPreview ? sideResourcePreview.open(card.title, sourceColumn)
      : vscode.window.createWebviewPanel('studio.resourcePreview', card.title, chatPreview ? await chatPreview({ kind: 'panel' }) : vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
    for (const listener of resourceBindings.get(preview) ?? []) listener.dispose();
    const url = new URL(mount ? mount + result.url : result.url, origin); url.hash = new URL(session.ready.url).hash;
    preview.webview.options = { enableScripts: true, localResourceRoots: [], ...(mount ? {} : { portMapping: [{ webviewPort: Number(origin.port), extensionHostPort: Number(new URL(session.ready.url).port) }] }) };
    preview.iconPath = new vscode.ThemeIcon('preview');
    const clipboard = bindProjectClipboard(preview.webview);
    const browser = bindProjectBrowserOpen(preview.webview, chatPreview);
    const subscriptions = [clipboard, browser, preview.webview.onDidReceiveMessage(message => clipboard.receive(message) || browser.receive(message)),
      vscode.window.onDidChangeActiveColorTheme(() => void preview.webview.postMessage({ type: 'workflow-host', theme: theme() })), session.onExit(() => preview.dispose())];
    void session.closed.then(() => { if (resourceBindings.get(preview) === subscriptions) preview.dispose(); });
    resourceBindings.set(preview, subscriptions);
    subscriptions.push(preview.onDidDispose(() => {
      for (const listener of subscriptions) listener.dispose();
      if (resourceBindings.get(preview) === subscriptions) resourceBindings.delete(preview);
    }));
    preview.webview.html = projectFrameHtml(url.href, card.title, owner.uri, theme(), globalThis.crypto.randomUUID().replace(/-/g, ''), vscode.env.language,
      undefined, undefined, false, false, true, undefined, { contextMenuId: webviewContextMenuId(context, preview) });
  };
  const assistant = new AssistantViewProvider(context, launcher, output,
    (project, view, signal) => createWorkspace(project, undefined, view, undefined, signal, false, 'restore'), true, context.subscriptions, false);
  const mountBot = async (project: Project, view: vscode.WebviewView, signal: AbortSignal, conversationId?: string, create = false, chatPreview?: BotChatPreview, explicitConversation = true) => {
    sidebarProjects.add(project);
    updateEntry();
    try {
      const running = await createWorkspace(project, undefined, view, undefined, signal, false, create ? 'new' : project.projectType === 'bot' ? 'restore' : undefined, conversationId, undefined, chatPreview, explicitConversation);
      void running.closed.then(() => { sidebarProjects.delete(project); updateEntry(); });
      return running;
    } catch (error) {
      sidebarProjects.delete(project);
      updateEntry();
      throw error;
    }
  };
  void sidebar.start(assistant, () => provider.projects, mountBot);
  const remote = remoteWorkbench(vscode, account, theme);
  context.subscriptions.push(vscode.commands.registerCommand('studio.internalRemoteWorkbenchTasks', remote.list));
  if (launcher.botChats) context.subscriptions.push(registerBotChatView(launcher, mountBot, 'bot', remote), registerGitReviewView(context));
  if (launcher.workflowWorkbench) context.subscriptions.push(registerBotChatView(launcher, mountBot, 'workflow', remote));
  if (launcher.kanbanWorkbench) context.subscriptions.push(registerBotChatView(launcher, mountBot, 'kanban', remote));
  const mode = new StudioModeController(context, output, account.platform);
  const trace = new TraceView(context, openProject, output);
  const prepareProjectReplacement = async (uri: string, signal: AbortSignal, scope: ProjectReplacementScope): Promise<vscode.Disposable> => {
    signal.throwIfAborted();
    const directory = vscode.Uri.parse(uri).fsPath;
    assertNotUpgrading([directory]);
    upgrading.set(uri, scope);
    ++scanEpoch;
    let processHold: { dispose(): void } | undefined;
    const release = new vscode.Disposable(() => { processHold?.dispose(); upgrading.delete(uri); scheduleRefresh(); });
    const assertSaved = () => {
      const dirtyInside = (document: { uri: vscode.Uri; isDirty: boolean }) => document.isDirty && document.uri.toString().startsWith(`${uri}/`);
      if (vscode.workspace.textDocuments.some(dirtyInside) || vscode.workspace.notebookDocuments.some(dirtyInside)) {
        throw new Error(t('Save the project files before upgrading.'));
      }
    };
    try {
      assertSaved();
      const pending: Promise<unknown>[] = [];
      signal.throwIfAborted();
      for (const [controller, entry] of starting) {
        if (usesProject(startingSources.get(controller) ?? [entry.folderPath], uri, scope)) {
          const done = startingDone.get(controller);
          if (done) { pending.push(done); }
          controller.abort();
        }
      }
      for (const [session, sources] of sessionSources) {
        if (usesProject(sources, uri, scope)) { const stop = sessionStops.get(session); if (stop) { pending.push(stop()); } }
      }
      for (const [terminal, owner] of terminals) {
        if (owner === uri || owner.startsWith(`${uri}/`)) { terminal.dispose(); terminals.delete(terminal); }
      }
      await Promise.all(pending);
      signal.throwIfAborted();
      processHold = await launcher.holdProjectReplacement?.(directory, signal, scope);
      await Promise.all([...settling].filter(([key]) => key.startsWith(`${uri}#entry=`)).map(([, pending]) => pending));
      assertSaved();
      return release;
    } catch (error) { release.dispose(); throw error; }
  };
  const toolInstances = new ToolInstances(context, (kind, subscriptions, restored, options) => {
    if (kind === 'trace') {
      const instance = new TraceView(context, openProject, output, trace, subscriptions, options?.projectUri);
      return { update: (projects, preferred) => instance.update(projects, preferred), resolve: view => instance.resolve(view) };
    }
    if (kind === 'assistant') {
      const fixedFolder = options?.folderPath
        ? { uri: vscode.Uri.file(options.folderPath).toString(), folderPath: options.folderPath, name: options.folderName || options.folderPath.split(/[\\/]/).filter(Boolean).pop() || options.folderPath }
        : undefined;
      const workbench = options?.workbench === true || fixedFolder ? { folder: fixedFolder } : undefined;
      const instance = new AssistantViewProvider(context, launcher, output,
        async (project, view, signal) => {
          if (workbench) { sidebarProjects.add(project); }
          try {
            const running = await createWorkspace(project, undefined, view, undefined, signal, false, restored ? 'restore' : 'new');
            if (workbench) { void running.closed.then(() => sidebarProjects.delete(project)); }
            return running;
          } catch (error) {
            if (workbench) { sidebarProjects.delete(project); }
            throw error;
          }
        }, false, subscriptions, false, workbench);
      return { update() {}, resolve: view => {
        const entry = options?.assistantEntry;
        if (workbench && typeof entry === 'string' && entry.length > 0 && entry.length <= 32_768) {
          assistantEntries.set(view, { entry, hasFolder: !!fixedFolder });
        }
        return instance.resolveWebviewView(view);
      } };
    }
    throw new Error(t('The project entry has changed or is no longer available.'));
  }, false);
  const inspectProjects = async (epoch: number): Promise<void> => {
    if (upgrading.size) { return; }
    if (!launcher.available || !vscode.workspace.isTrusted) { releaseIssue = { message: vscode.workspace.isTrusted ? t('Project transfers are unavailable in this extension host.') : t('Trust the current workspace first.') }; provider.projects = []; launcher.updateAnalysisProjects?.([]); provider.refresh(); updateEntry(); return; }
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (lockedWindow && root && launcher.hasProjectDependencies && launcher.installDownloadedDependencies && !await launcher.hasProjectDependencies(root.fsPath)) {
      if (disposed || epoch !== scanEpoch) return;
      if (failedRuntime?.root !== root.toString()) {
        installingRelease = true;
        releaseIssue = { message: t('Preparing project runtime'), installing: true };
        updateEntry();
        try {
          await dependencyProgress.run({ title: t('Preparing project runtime'), directory: root.fsPath, signal: releaseLifetime.signal },
            ({ signal, append }) => launcher.installDownloadedDependencies!(root.fsPath, signal, append));
        } catch (error) {
          failedRuntime = { root: root.toString(), message: error instanceof Error ? error.message : String(error) };
        } finally { installingRelease = false; }
      }
      if (disposed || epoch !== scanEpoch) return;
      if (failedRuntime?.root === root.toString()) {
        releaseIssue = { message: failedRuntime.message, action: t('Retry') };
        provider.projects = []; provider.refresh(); updateEntry();
        return;
      }
    }
    const candidates = await findProjectCandidates((vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri), () => disposed || epoch !== scanEpoch);
    if (disposed || epoch !== scanEpoch || upgrading.size) { return; }
    const byPath = new Map(candidates.map(uri => [uri.fsPath, uri]));
    const result = await launcher.inspect([...byPath.keys()]);
    if (disposed || epoch !== scanEpoch || upgrading.size) { return; }
    releaseIssue = lockedWindow && root && !result.projects.some(project => project.folderPath === root.fsPath && project.entryId === project.defaultEntry)
      ? { message: result.errors[0] || t('Studio could not find the default project entry. Check the project files and retry.'), action: t('Retry') } : undefined;
    provider.projects = result.projects.filter(project => byPath.has(project.folderPath)).map(project => ({ ...project, uri: byPath.get(project.folderPath)!.toString() }));
    launcher.updateAnalysisProjects?.(provider.projects);
    await refreshResources();
    if (disposed || epoch !== scanEpoch || upgrading.size) return;
    for (const error of result.errors) { output.appendLine(`Workflow inspection: ${error}`); }
    provider.refresh(); updateEntry();
  };
  const refresh = (): Promise<void> => {
    clearTimeout(refreshTimer); refreshTimer = undefined;
    resumeRefresh?.(); resumeRefresh = undefined;
    if (disposed) { return Promise.resolve(); }
    ++scanEpoch; refreshRequested = true;
    if (refreshing) { return refreshing; }
    refreshing = (async () => {
      try {
        while (refreshRequested && !disposed) {
          // Keep callers waiting through changes scheduled during the current scan.
          if (refreshTimer) { await new Promise<void>(resolve => { resumeRefresh = resolve; }); }
          if (disposed) { return; }
          refreshRequested = false;
          const epoch = scanEpoch;
          try { await inspectProjects(epoch); }
          catch (error) { if (!disposed && epoch === scanEpoch) { throw error; } }
        }
      } finally { refreshing = undefined; }
    })();
    return refreshing;
  };
  const scheduleRefresh = (): void => {
    if (disposed) { return; }
    ++scanEpoch; refreshRequested = true;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => void refresh().catch(error => output.appendLine(String(error))), 350);
  };
  const changedFile = (uri: vscode.Uri): void => {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder || uri.path.slice(folder.uri.path.length).split('/').some(part => ignoredProjectDirectories.has(part))) { return; }
    scheduleRefresh();
  };
  const closeTerminals = (): void => { for (const terminal of terminals.keys()) { terminal.dispose(); } terminals.clear(); };
  const register = <Args extends unknown[]>(command: string, callback: (...args: Args) => unknown): vscode.Disposable => vscode.commands.registerCommand(command, async (...args: Args) => {
    try { return await callback(...args); }
    catch (error) { output.appendLine(String(error)); await vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error)); }
  });
  context.subscriptions.push(register('studio.internalRecoverRelease', async () => {
    if (remoteWindow) { remoteWindow.retry(); return; }
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!lockedWindow || !root || !releaseIssue || installingRelease || !vscode.workspace.isTrusted) return;
    failedRuntime = undefined;
    await refresh();
  }));
  const updateRuntimeDependencyStatus = launcher.runtimeDependencies && registerRuntimeDependencyIndicators(context, launcher.runtimeDependencies,
    (directory, signal) => prepareProjectReplacement(vscode.Uri.file(directory).toString(), signal, 'runtime'), output, dependencyProgress, () => {
      const project = currentProject();
      if (!project || lockedWindow || project.assistant || project.builtin || project.distribution === 'release') return;
      const root = vscode.Uri.parse(project.uri);
      if (root.scheme === 'file') return vscode.Uri.joinPath(root, 'package.json');
    });
  const watcher = vscode.workspace.createFileSystemWatcher('**/{steamharness.json,index.ts,index.html,config.json,configuration.json}');
  const projectSerializer: vscode.WebviewPanelSerializer = { deserializeWebviewPanel: async (panel, state: { projectUri?: string; entryId?: string } | undefined) => {
    await initialScan;
    let project = state?.projectUri ? findProject(state.projectUri, state.entryId) : undefined;
    if (!project && state?.projectUri && vscode.workspace.isTrusted && launcher.available) {
      try { project = await resolveProjectTab(vscode.Uri.parse(state.projectUri), state.entryId); }
      catch { /* Non-file built-in projects have their own resolver below. */ }
    }
    if (!project && state?.projectUri && launcher.inspectAnalysis) {
      try { const analysis = await launcher.inspectAnalysis(); if (analysis.uri === state.projectUri) project = analysis; }
      catch { panel.dispose(); return; }
    }
    if (!project) { panel.dispose(); return; }
    if (panel.viewType !== 'studio.project') {
      await createWorkspace(project, panel, undefined, undefined, undefined, false, project.projectType === 'bot' ? 'restore' : undefined);
      return;
    }
    const key = projectWindowKey(project);
    const pending = opening.get(key);
    if (pending) { await pending.ready; }
    if (findWorkspace(project, true)?.running) { panel.dispose(); return; }
    await trackProjectOpening(key, panel, createWorkspace(project, panel, undefined, vscode.ViewColumn.One, undefined, false, project.projectType === 'bot' ? 'restore' : undefined));
  } };
  context.subscriptions.push(launcher, provider, projectWindows,
    vscode.window.registerTreeDataProvider('studio.projects', projectWindows),
    vscode.window.registerWebviewPanelSerializer('studio.project', projectSerializer),
    vscode.window.registerWebviewPanelSerializer('studio.projectTool', projectSerializer),
    register('studio.internalHoldProjectReplacement', async (directory: string, signal: AbortSignal, fromAssistant?: boolean) => {
      // The steamharness assistant references the installation as a resource, but runs from its own built-in directory.
      const keepAssistant = fromAssistant === true ? await launcher.localAssistantDirectory?.() : undefined;
      return prepareProjectReplacement(vscode.Uri.file(directory).toString(), signal, keepAssistant ? { keepAssistant } : 'project');
    }),
    register('studio.internalOpenProjectSchedules', async (target: { uri?: string; entryId?: string } = {}) => {
      if (!launcher.openProjectSchedules || !vscode.workspace.isTrusted) throw new Error(t('Schedules are available for trusted local Workflow source projects.'));
      let project: Project | undefined;
      if (target.uri) {
        const uri = vscode.Uri.parse(target.uri);
        if (uri.scheme !== 'file' || uri.query || uri.fragment || !await vscode.commands.executeCommand<boolean>('studio.internalSidebarProjectTrust', uri.toString(), false)) {
          throw new Error(t('Trust this project folder before running it.'));
        }
        project = await resolveProjectTab(uri, target.entryId);
      } else project = currentProject();
      if (!project || !projectAvailable(project)) throw new Error(t('The project entry has changed or is no longer available.'));
      const selected = project;
      await launcher.openProjectSchedules(selected, async (id, liveUrl) => {
        if (!projectConversationId(id) || !projectAvailable(selected) || !await vscode.commands.executeCommand<boolean>('studio.internalSidebarProjectTrust', vscode.Uri.file(selected.folderPath).toString(), false)) {
          throw new Error(t('Trust this project folder before running it.'));
        }
        if (liveUrl && findWorkspace(selected)?.session.ready.url !== liveUrl) {
          const title = projectDisplayName(selected);
          const panel = vscode.window.createWebviewPanel('studio.workflowScheduledRun', title, vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
          const pick = bindProjectPathPicker(panel.webview, vscode.Uri.file(selected.folderPath));
          const clipboard = bindProjectClipboard(panel.webview);
          const localFilePaths = !vscode.env.remoteName && !launcher.previewWeb;
          const openPath = bindProjectPathOpen(panel.webview, vscode.Uri.file(selected.folderPath), localFilePaths && vscode.env.uiKind === vscode.UIKind.Desktop);
          const browser = bindProjectBrowserOpen(panel.webview);
          const download = bindProjectDownload(launcher.downloadDirectory ? vscode.Uri.file(launcher.downloadDirectory) : undefined);
          const receive = panel.webview.onDidReceiveMessage(message => { pick.receive(message) || clipboard.receive(message) || openPath.receive(message) || browser.receive(message) || download.receive(message); });
          const styling = vscode.window.onDidChangeActiveColorTheme(() => void panel.webview.postMessage({ type: 'workflow-host', theme: theme() }));
          panel.onDidDispose(() => { receive.dispose(); clipboard.dispose(); pick.dispose(); openPath.dispose(); browser.dispose(); download.dispose(); styling.dispose(); });
          panel.webview.html = projectFrameHtml(liveUrl, title, selected.uri, theme(), globalThis.crypto.randomUUID().replace(/-/g, ''), vscode.env.language,
            undefined, undefined, false, false, true, undefined, { contextMenuId: webviewContextMenuId(context, panel), showScheduledRun: id, localFilePaths, attachmentPreview: true });
          return;
        }
        await openProject(selected, undefined, undefined, true);
        const entry = findWorkspace(selected);
        if (!entry) throw new Error(t('Unable to open the resource.'));
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([entry.ready, new Promise<never>((_resolve, reject) => { timeout = setTimeout(() => reject(new Error(t('Unable to open the resource.'))), 20_000); })]);
          await entry.panel.webview.postMessage({ type: 'workflow-host', showScheduledRun: id });
        } finally { clearTimeout(timeout); }
      });
    }),
    register('studio.openProjectConfigurations', async (projectDir: string, entryId?: string) => {
      if (!vscode.workspace.isTrusted) throw new Error(t('Trust the current workspace first.'));
      const uri = vscode.Uri.file(projectDir).toString();
      let project = findProject(uri, entryId);
      if (!project) { await refresh(); project = findProject(uri, entryId); }
      if (!project) {
        const inspected=await launcher.inspect([projectDir]);
        const candidate=inspected.projects.find(project=>project.folderPath===projectDir && project.entryId===(entryId??project.defaultEntry));
        if(!candidate)throw new Error(t('Studio Control requires a Workflow project directory.'));
        project={...candidate,uri};externalProjects.set(projectWindowKey(project),project);
      }
      await openProject(project);
      const entry = findWorkspace(project);
      if (!entry) throw new Error(t('Project configurations are unavailable.'));
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([entry.ready, new Promise<never>((_resolve,reject) => { timeout=setTimeout(()=>reject(new Error(t('Unable to open the resource.'))),20_000); })]);
        await entry.panel.webview.postMessage({type:'workflow-host',openConfigurations:true});
      } finally { clearTimeout(timeout); }
      return {opened:true};
    }),
    register('studio.openProjectRelease', async () => {
      const source = currentProject();
      if (!projectScanReady || lockedWindow || !source || source.distribution === 'release' || !launcher.prepareDistribution || !vscode.workspace.isTrusted) return;
      for (const document of vscode.workspace.textDocuments.filter(document => document.isDirty && document.uri.toString().startsWith(`${source.uri}/`))) {
        if (!await document.save()) throw new Error(t('Save the project files before building a release.'));
      }
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Preparing release'), cancellable: true }, async (progress, token) => {
        const abort = new AbortController(), subscription = token.onCancellationRequested(() => abort.abort());
        try {
          const built = await launcher.prepareDistribution!(source, true, abort.signal, message => progress.report({ message }));
          if (built.mode !== 'release' || !built.entries?.includes(source.entryId)) throw new Error(t('This entry is not included in the release.'));
          await openReleaseProjectWindow(built.directory, source.uri, abort.signal);
        } finally { subscription.dispose(); }
      });
    }),
    register('studio.openProject', (target?: Project, viewColumn?: vscode.ViewColumn) => openProject(target, viewColumn)), register('studio.refreshProjectView', refresh),
    register('studio.internalRunProjectEntry', async ({ uri, entryId, conversationId, assistantNotice, botArtifacts, botMemory }: { uri: string; entryId?: string; conversationId?: string; assistantNotice?: string; botArtifacts?: true; botMemory?: true }) => {
      await initialScan;
      if (!vscode.workspace.isTrusted) { throw new Error(t('Trust the current workspace first.')); }
      const botPanel = botMemory === true ? 'memory' : botArtifacts === true ? 'artifacts' : undefined;
      if (conversationId !== undefined && !projectConversationId(conversationId)) return;
      if (assistantNotice !== undefined) {
        // A window handoff is only a lookup key. Resolve the destination again in this window's signed-in workspace.
        await account.waitForWorkspaceAccount();
        const scope = account.workspace();
        if (!scope || !conversationId || typeof assistantNotice !== 'string' || !/^local-[a-f0-9-]{36}$/.test(assistantNotice)) {
          throw new Error(t('Unable to open the resource.'));
        }
        const notice = await vscode.commands.executeCommand<import('./notification-store').LocalNotice>(
          'studio.internalNotifications', scope.owner, { kind: 'open', id: assistantNotice });
        const folder = notice?.assistant?.folder && vscode.Uri.parse(notice.assistant.folder).toString();
        const current = () => !disposed && account.workspace() === scope;
        if (!current() || !folder || notice?.origin !== 'local' || notice.id !== assistantNotice ||
            notice.target?.ref !== DEVELOPER_ASSISTANT_PROJECT_ID || notice.target.session !== conversationId ||
            (uri !== folder && (uri !== vscode.workspace.workspaceFile?.toString() || uri !== notice.assistant?.workspace))) {
          throw new Error(t('Unable to open the resource.'));
        }
        await vscode.commands.executeCommand('studio.internalEnterIdeMode');
        await assistant.reveal(folder, conversationId, notice.turnId, current);
        return;
      }
      if (conversationId && vscode.workspace.workspaceFile?.toString() === uri && await sidebar.openAssistantConversation(conversationId)) return;
      if (botPanel && vscode.workspace.workspaceFile?.toString() === uri && await sidebar.openAssistantBotPanel(botPanel)) return;
      const select = () => provider.projects.find(project => project.uri === uri && project.entryId === (entryId ?? project.defaultEntry));
      let project = select();
      if (!project) { await refresh(); project = select(); }
      if (!project || !projectAvailable(project) || conversationId && project.projectType !== 'bot'
        || botPanel && project.projectType !== 'bot') { throw new Error(t('The project entry has changed or is no longer available.')); }
      if (lockedWindow || await vscode.commands.executeCommand<boolean>('studio.internalIsReleaseWindow').then(Boolean, () => false)) {
        await vscode.commands.executeCommand('studio.internalLaunchProjectEntry', { uri, entryId: project.entryId, conversationId, botArtifacts, botMemory });
      } else {
        await openProject(project, undefined, undefined, false, conversationId, botPanel);
      }
    }),
    register('studio.openProjectWindow', (target?: Project) => openProjectWindow(target)),
    register('studio.openProjectInTab', async (target?: string) => {
      if (!vscode.workspace.isTrusted) { throw new Error(t('Trust the current workspace first.')); }
      await account.waitForWorkspaceAccount?.();
      const scope = account.workspace?.();
      const current = () => !disposed && vscode.workspace.isTrusted && account.workspace?.() === scope;
      const library = target ? [] : await libraryProjectTabs(readProjectHistory(context), projectIcons, launcher.isBuiltinProjectDirectory);
      if (!current()) return;
      const opened = [...provider.projects, ...[...externalProjects.values()].filter(project => findWorkspace(project)?.running)]
        .filter(project => !launcher.isBuiltinProjectDirectory?.(project.folderPath));
      const tab = await chooseProjectTab(opened, target, library);
      if (!tab || !current()) return;
      const available = () => {
        if (!current()) return false;
        if (!tab.library) return true;
        const history = readProjectHistory(context), uri = tab.uri.toString();
        return history.recent.some(row => row.kind === 'folder' && row.uri === uri) || history.imported.some(row => row.uri === uri);
      };
      if (tab.library && !await vscode.commands.executeCommand<boolean>('studio.internalSidebarProjectTrust', tab.uri.toString(), true)) {
        throw new Error(t('Trust this project folder before running it.'));
      }
      if (!available()) return;
      const project = await resolveProjectTab(tab.uri, tab.entryId, tab.library && { ...tab.library, current: available });
      if (available()) await openProject(project, undefined, undefined, true);
    }),
    vscode.commands.registerCommand('studio.internalUpdateWindowChrome', (chrome: ProjectWindowChrome) => { if (chrome.revision >= windowChrome.revision) { windowChrome = chrome; syncWindowChrome(); } }),
    vscode.commands.registerCommand('studio.internalCancelSteamPreparation', () => steamPreparation?.abort()),
    vscode.commands.registerCommand('studio.internalPrepareSteamProject', async (projectUri?: string, entryId?: string, conversationId?: string, botArtifacts?: true, botMemory?: true) => {
      if (remoteWindow) return projectUri === remoteWindow.target.projectUri && remoteWindow.prepare();
      const project = projectUri ? findProject(projectUri, entryId) : currentProject();
      if (conversationId !== undefined && (!projectConversationId(conversationId) || project?.projectType !== 'bot')) return false;
      if (!project || !projectAvailable(project)) {
        if (entryId !== undefined) { throw new Error(t('The project entry has changed or is no longer available.')); }
        return false;
      }
      steamPreparation?.abort();
      const controller = new AbortController();
      steamPreparation = controller;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let panelClosed: vscode.Disposable | undefined;
      let abort!: () => void;
      const canceled = new Promise<never>((_resolve, reject) => {
        abort = () => reject(controller.signal.reason);
        controller.signal.addEventListener('abort', abort, { once: true });
      });
      try {
        const botPanel = project.projectType === 'bot' ? botMemory === true ? 'memory' : botArtifacts === true ? 'artifacts' : undefined : undefined;
        await Promise.race([openProject(project, vscode.ViewColumn.One, controller.signal, false, conversationId, botPanel), canceled]);
        const entry = findWorkspace(project, true);
        if (!entry?.running) { return false; }
        panelClosed = entry.panel.onDidDispose(() => controller.abort());
        await Promise.race([entry.ready, canceled, new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error(t('The project view did not finish loading. Try again.'))), 20_000);
        })]);
        return !controller.signal.aborted && entry.running && projectAvailable(project);
      } catch (error) {
        if (controller.signal.aborted) { return false; }
        throw error;
      } finally {
        clearTimeout(timeout); panelClosed?.dispose(); controller.signal.removeEventListener('abort', abort);
        if (steamPreparation === controller) { steamPreparation = undefined; }
      }
    }),
    register('studio.openAnalysis', async () => {
      if (!launcher.inspectAnalysis) { throw new Error(t('Studio Analysis is unavailable in this environment.')); }
      await openProject(await launcher.inspectAnalysis());
    }),
    register('studio.openProjectSource', async (target?: Project) => {
      const selected = target?.uri ? findProject(target.uri,target.entryId) : currentProject();
      if (selected) { await vscode.window.showTextDocument(vscode.Uri.joinPath(vscode.Uri.parse(selected.uri), 'steamharness.json')); }
    }),
    register('studio.openProjectDemo', () => openProject(provider.projects.find(entry => entry.id === 'b20a7d1d-b6f5-4b0c-8589-265d56fc879a') ?? currentProject())),
    register('studio.openProjectCli', async () => {
      const project = currentProject();
      if (!project || !vscode.workspace.isTrusted || !launcher.available) { return; }
      const entry = await launcher.cliEntry(project.folderPath);
      assertNotUpgrading([project.folderPath]);
      const runtime = await launcher.nodeRuntime?.();
      const terminal = vscode.window.createTerminal({ name: 'SteamHarness CLI', cwd: project.folderPath,
        env: runtime ? { ...runtime.env, ELECTRON_RUN_AS_NODE: runtime.electron ? '1' : null } : { ELECTRON_RUN_AS_NODE: '1' } });
      terminals.set(terminal, project.uri);
      const quote = (value: string): string => process.platform === 'win32' ? `"${value.replace(/"/g, '""')}"` : `'${value.replace(/'/g, "'\\''")}'`;
      const executable = runtime && !runtime.electron ? 'node' : quote(runtime?.nodePath || vscode.workspace.getConfiguration('studio').get<string>('project.nodePath') || process.execPath);
      terminal.sendText(`${executable} ${quote(entry)} --help`); terminal.show();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      for (const [controller, project] of starting) { if (!projectAvailable(project)) { controller.abort(); } }
      for (const entry of workspaces.values()) { if (!projectAvailable(entry.project)) { entry.panel.dispose(); } }
      scheduleRefresh();
    }), vscode.workspace.onDidGrantWorkspaceTrust(scheduleRefresh), vscode.window.onDidChangeActiveTextEditor(scheduleEntry),
    vscode.window.onDidCloseTerminal(terminal => terminals.delete(terminal)),
    watcher, watcher.onDidChange(changedFile), watcher.onDidCreate(changedFile), watcher.onDidDelete(changedFile),
    { dispose: () => { disposed = true; steamPreparation?.abort(); ++scanEpoch; clearTimeout(refreshTimer); resumeRefresh?.(); resumeRefresh = undefined; clearTimeout(entryTimer); closeTerminals(); for (const controller of starting.keys()) { controller.abort(); } for (const entry of workspaces.values()) { entry.panel.dispose(); } for (const session of sessions) { void session.close(); } } });
  context.subscriptions.push(projectIcons.onDidChange(scheduleEntry));
  if (account.platform) context.subscriptions.push(account.onDidChange(scheduleEntry), vscode.window.onDidChangeWindowState(state => { if (state.focused) scheduleEntry(); }));
  if (account.platform) context.subscriptions.push(register('studio.internalConnectProjectPlatform', async (purpose: 'project' | 'ai' | 'web-app') => {
    if (!['project', 'ai', 'web-app'].includes(purpose)) return;
    const project = currentProject();
    if (!project) throw new Error(t('Select a SteamHarness project folder.'));
    const target = purpose === 'web-app' && !project.entries.some(entry => entry.entryId === project.entryId && entry.webApp)
      ? project.entries.find(entry => entry.webApp) : undefined;
    const selected = target ? findProject(project.uri, target.entryId) : project;
    if (!selected || purpose === 'web-app' && !selected.entries.some(entry => entry.entryId === selected.entryId && entry.webApp)) {
      throw new Error(t('This entry does not declare a hosted Web App.'));
    }
    if (!findWorkspace(selected, true)) await openProject(selected);
    await findWorkspace(selected, true)?.session.connectPlatform?.(purpose, selected.entryId);
  }));
  initialScan = (async () => {
    lockedWindow = await Promise.resolve(vscode.commands.executeCommand<boolean>('studio.internalIsReleaseWindow')).then(value => value === true, () => false);
    if (lockedWindow && !vscode.workspace.workspaceFolders?.length && !vscode.workspace.workspaceFile && vscode.env.uiKind === 1) {
      const target = await vscode.commands.executeCommand<RemoteWindowTarget | undefined>('studio.internalGetRemoteProjectWindow');
      if (target && !disposed) {
        remoteWindow = new RemoteProjectWindow(vscode, account, target, theme, () => windowChrome, updateEntry);
        context.subscriptions.push(remoteWindow);
        return;
      }
    }
    await refresh();
  })().catch(error => { output.appendLine(`Workflow: ${String(error)}`); releaseIssue = { message: error instanceof Error ? error.message : String(error), action: t('Retry') }; });
  await initialScan;
  projectScanReady = true;
  updateEntry();
  return { getProjects: () => [...provider.projects], getAppearance: appearance, onDidChangeProjects: provider.onDidChange, refreshResources };
}
