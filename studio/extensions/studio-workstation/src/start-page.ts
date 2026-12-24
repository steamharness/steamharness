import * as vscode from 'vscode';
import { defaultProjectCardBackgroundColor } from '@steamharness/project-card-metadata';
import { projectAvatarDataUrl } from '@steamharness/project-card-metadata/avatar';
import { readProjectInfo, resolveProjectName } from '@steamharness/project-info';
import { t } from './localization';
import type { Launcher } from './workflow-cli-types';
import type { AccountController } from './workflow-auth';
import { projectVersion, type Project } from './workflow-types';
import type { WindowAppearance } from './project-window-appearance';
import type { CreatedProject, PendingProjectSetup, ProjectCreationDialog, ProjectCreationDialogResult, StartProject, StudioStartState } from './start-page-types';
import { rememberImportedProjects, type RecentProject } from './projects';
import { updateProjectHistory } from './project-history';
import { chooseProjectWindow, openProjectFolder, type ProjectWindowOptions } from './project-window';
import { getStartRecommendationsProvider, onDidChangeStartRecommendations, normalizeStartRecommendations } from './start-page-recommendations';
import type { ProjectDependencyProgress } from './project-dependency-progress';
import type { FolderBotWorkspace } from './project-sidebar-types';
export { registerStartRecommendationsProvider } from './start-page-recommendations';

const PENDING_KEY = 'studio.pendingProjectSetups';
const LAST_SETUP_KEY = 'studio.lastProjectSetupId';
const INSTALL_LOG_LIMIT = 200_000;

export function startPageLabels(): Record<string, string> {
  return {
    overview: t('Project Overview'), create: t('New Project'), examples: t('Examples'), upload: t('Upload Project'),
    noWorkspace: t('No project is open.'),
    projectFolder: t('Project Folder'), entries: t('Project Entries'), defaultEntry: t('Default Entry'), openEntry: t('Open Entry'),
    localVersion: t('Local Version'), serverVersion: t('Server Version'), upgrade: t('Upgrade...'), updateAvailable: t('Update Available'),
    upToDate: t('Up to Date'), localNewer: t('Local Version Is Newer'), downloadUnavailable: t('Source download is unavailable.'),
    unavailable: t('Unavailable'), retry: t('Retry Project Setup'),
    installFailed: t('Dependency installation failed'), cancelled: t('Project setup cancelled'), installing: t('Installing Dependencies'),
    validating: t('Validating Project'), registering: t('Registering Project'),
    validationFailed: t('Project validation failed'), registrationFailed: t('Server registration needs attention'), details: t('Details'),
    installationLog: t('Installation Log'), noInstallationOutput: t('No installation output yet.'),
    projectType: t('Project Type'), template: t('Project Template'), starter: t('Minimal Project'),
    dependencyMode: t('Dependency mode'), 'dependency.studio': t('Follow Studio'), 'dependency.fixed': t('Fixed version'), 'dependency.npm': 'npm',
    'dependencyHint.studio': t('Use the Core and CLI bundled with the current Studio.'),
    'dependencyHint.fixed': t('Save the current Core and CLI archives in the project.'),
    'dependencyHint.npm': t('Pin the latest stable version available for both packages on npm.'),
    projectName: t('Project Name'), projectNamePlaceholder: t('e.g. my-project'),
    parentDirectory: t('Project Parent Folder'), parentDirectoryPlaceholder: t('Choose or enter an existing folder path'),
    browse: t('Choose Folder'), createLocation: t('Will create in {0}'),
    confirmCreate: t('Create'), cancel: t('Cancel'), requiredName: t('Enter a project name.'),
    requiredParent: t('Choose an existing parent folder.'),
    invalidName: t('Choose a valid folder name without path separators or reserved characters.'),
    nameLeadingDot: t('Project name cannot start with a dot (.).'),
    nameTrailingDot: t('Project name cannot end with a dot (.).'),
    nameInvalidChars: t('Project name cannot contain path separators or reserved characters (<>:"/\\|?*).'),
    nameReserved: t('Project name cannot use a reserved system name (such as CON, NUL, or AUX).'),
    nameTooLong: t('Project name is too long (maximum 120 characters).'),
    'type.workflow': t('Workflow'), 'type.bot': t('Bot'), 'type.conversation': t('Conversation'), 'type.kanban': t('Kanban'),
    'type.aggregate': t('Aggregate Project'),
  };
}

export function readPendingProjectSetups(value: unknown): PendingProjectSetup[] {
  if (!Array.isArray(value)) { return []; }
  return value.filter((item): item is PendingProjectSetup => !!item && typeof item.id === 'string' && /^[a-f0-9-]{36}$/i.test(item.id)
    && (item.projectId === undefined || item.projectId === '' || typeof item.projectId === 'string' && /^[a-f0-9-]{36}$/i.test(item.projectId))
    && typeof item.name === 'string' && !!item.name && typeof item.directory === 'string' && !!item.directory
    && ['workflow', 'bot', 'kanban'].includes(item.projectType) && ['failed', 'cancelled'].includes(item.status));
}

interface ProjectSource {
  getProjects(): Project[];
  getFolderBotWorkspace?(): FolderBotWorkspace | undefined;
  getAppearance?(project: Project): WindowAppearance;
  onDidChangeProjects: vscode.Event<void>;
}

function summarizeProjects(source: ProjectSource, roots: Set<string>, recent: ReadonlyMap<string, RecentProject>): StartProject[] {
  const prefixes = [...roots].map(root => root.endsWith('/') ? root : `${root}/`);
  const aggregates = new Map<string, Map<string, Project>>();
  for (const project of source.getProjects()) {
    if (project.assistant || project.builtin || (!roots.has(project.uri) && !prefixes.some(prefix => project.uri.startsWith(prefix)))) { continue; }
    const key = `${project.id}:${project.uri}`;
    let aggregate = aggregates.get(key);
    if (!aggregate) { aggregates.set(key, aggregate = new Map()); }
    aggregate.set(project.entryId, project);
  }
  return [...aggregates.values()].map(discovered => {
    const first = discovered.values().next().value!;
    const project = discovered.get(first.defaultEntry) ?? first;
    const defaultType = project.entries.find(entry => entry.entryId === project.defaultEntry)?.type ?? project.projectType;
    const appearance = source.getAppearance?.(project);
    const avatarUrl = appearance?.avatarUrl ?? recent.get(project.uri)?.avatarUrl ?? projectAvatarDataUrl(project.aggregateProjectCard, defaultType);
    const entries = project.entries.map(entry => {
      const resolved = discovered.get(entry.entryId);
      const projectType = resolved?.projectType ?? entry.type;
      const card = resolved?.projectCard ?? entry.projectCard;
      return { entryId: entry.entryId, name: resolved?.name ?? resolveProjectName(entry.name, readProjectInfo(entry), vscode.env.language), projectType,
        avatarUrl: card ? projectAvatarDataUrl(card, projectType) : undefined, available: !!resolved };
    });
    return { uri: project.uri, projectId: project.id || undefined, storeImported: appearance?.storeImported ?? recent.get(project.uri)?.storeImported, distribution: project.distribution === 'release' ? 'release' : recent.get(project.uri)?.distribution === 'download' ? 'download' : 'source',
      defaultEntry: project.defaultEntry, name: appearance?.name ?? project.aggregateName, description: project.manifest?.description,
      version: projectVersion(project), projectType: entries.length > 1 ? 'aggregate' : defaultType, folderPath: project.folderPath,
      avatarUrl, entries };
  });
}

export class StudioStartController implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly state: StudioStartState;
  private launchpadVisible = false;
  private disposed = false;
  private revision = 0;
  private requested = false;
  private forceRecommendations = false;
  private refreshing?: Promise<void>;
  private readonly storeUpdates = new Map<string, { installed?: string; version: string }>();
  private recommendationsKey?: string;
  private recommendationsAbort?: AbortController;
  private visibilityRevision = 0;
  private interval?: ReturnType<typeof setInterval>;
  private overviewStoreInterval?: ReturnType<typeof setInterval>;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly creation = new AbortController();
  private installationLog?: { id: string; uri: vscode.Uri; text: string };
  private readonly setupLogReads = new Map<string, Promise<string> | undefined>();
  private logDirty = false;
  private logWrites: Promise<void> = Promise.resolve();
  private logTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly context: vscode.ExtensionContext, private readonly launcher: Launcher,
    private readonly account: AccountController, private readonly projects: ProjectSource,
    private readonly recent: { getChildren(): RecentProject[]; onDidChangeTreeData: vscode.Event<void>; reconcile?(): Promise<void> },
    private readonly remember: (project: CreatedProject) => Promise<void>, private readonly output: vscode.OutputChannel,
    private readonly dependencyProgress: ProjectDependencyProgress) {
    this.state = { version: 1, platform: account.platform, labels: startPageLabels(), hasWorkspace: false, workspaceFolders: [], projects: [], recent: [], pending: [], busy: false,
      canCreate: !!launcher.templates && !!launcher.createProject && !!launcher.installDependencies };
    const register = <Args extends unknown[]>(command: string, callback: (...args: Args) => unknown): void => {
      this.subscriptions.push(vscode.commands.registerCommand(command, async (...args: Args) => {
        try { return await callback(...args); }
        catch (error) {
          if (this.disposed || (error instanceof Error && error.name === 'AbortError')) { return; }
          output.appendLine(`[${command}] ${String(error)}`);
          await vscode.window.showErrorMessage(t('Studio: {0}', this.errorMessage(error)));
        }
      }));
    };
    register('studio.internalStartPageVisibility', (launchpadVisible: boolean) => { ++this.visibilityRevision; this.setLaunchpadVisible(launchpadVisible === true); });
    register('studio.internalGetStartState', () => structuredClone(this.state));
    register('studio.getLocalCatalog', async (request: { query?: string; type?: string; page?: number } = {}) => {
      const pageSize = 24, page = Math.max(1, Math.trunc(request.page || 1));
      const term = request.query?.trim().toLocaleLowerCase() ?? '';
      const rows = (await this.launcher.templates?.() ?? []).filter(p => p.kind === 'example' && (!request.type || p.projectType === request.type) && `${p.name} ${p.description}`.toLocaleLowerCase().includes(term));
      return { items: rows.slice((page - 1) * pageSize, page * pageSize).map(p => ({ ...p,
        avatarUrl: projectAvatarDataUrl(undefined, p.projectType), accentColor: defaultProjectCardBackgroundColor(p.projectType) })), total: rows.length, pageSize };
    });
    register('studio.refreshStart', async () => {
      await vscode.commands.executeCommand('studio.refreshProjectView');
      this.forceRecommendations = true;
      await this.refresh();
    });
    register('studio.openStartRecommendation', (id?: string) => {
      const active = this.recommendationsContext();
      if (!active || active.key !== this.recommendationsKey) return;
      if (id !== undefined && !this.state.recommendations?.items.some(item => item.id === id)) return;
      return active.provider.open(id);
    });
    register('studio.createProject', (type?: string) => this.create('starter', type));
    register('studio.createExample', (id?: string) => this.create('example', id));
    register('studio.internalChooseProjectParent', async (directory: string) => {
      const selected = await vscode.window.showOpenDialog({ title: t('Project Parent Folder'), canSelectFiles: false,
        canSelectFolders: true, canSelectMany: false, defaultUri: vscode.Uri.file(directory) });
      return selected?.[0]?.fsPath;
    });
    register('studio.internalValidateProjectCreation', async (input: ProjectCreationDialogResult) => {
      try {
        await this.launcher.validateProjectCreation?.(input);
        return {};
      }
      catch (error) {
        const code = (error as { code?: string } | null)?.code;
        return { error: this.errorMessage(error), ...(code ? { code } : {}) };
      }
    });
    register('studio.showProjectSetupLog', async (setupId?: string) => {
      await this.flushInstallationLog();
      const id = setupId === undefined
        ? this.pending().find(project => this.isProjectWindow(project))?.id ?? this.context.globalState.get<string>(LAST_SETUP_KEY)
        : this.state.pending.find(project => project.id === setupId)?.id;
      if (!id || !/^[a-f0-9-]{36}$/i.test(id)) { throw new Error(t('No project setup log is available yet.')); }
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(this.installationLogUri(id)), { preview: true, preserveFocus: true });
    });
    register('studio.retryProjectSetup', (id?: string) => this.runCreation(async () => {
      const project = this.pending().find(entry => entry.id === id);
      if (project) { await this.setupInProjectWindow({ ...project, idAllocationError: undefined }); }
    }));
    register('studio.openCreatedProject', async (id?: string) => {
      const project = this.pending().find(entry => entry.id === id);
      if (project) { await this.validateCreated(project); await openProjectFolder(vscode.Uri.file(project.directory), () => !this.disposed); }
    });
    const schedule = (): void => {
      ++this.revision;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => { this.publish(); if (this.launchpadVisible || this.overviewStoreInterval !== undefined) { void this.refresh(); } }, 350);
    };
    this.subscriptions.push(projects.onDidChangeProjects(schedule), recent.onDidChangeTreeData(schedule), account.onDidChange(schedule),
      onDidChangeStartRecommendations(schedule),
      vscode.workspace.onDidChangeWorkspaceFolders(schedule),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.resumeProjectSetup()),
      vscode.window.onDidChangeWindowState(state => { if (state.focused) { this.resumeProjectSetup(); } }));
    this.publish();
    const visibilityRevision = this.visibilityRevision;
    void vscode.commands.executeCommand<boolean>('studio.internalGetStartVisibility').then(visible => {
      if (visibilityRevision === this.visibilityRevision) this.setLaunchpadVisible(visible === true);
    }, () => undefined);
    void this.refresh();
    this.resumeProjectSetup();
  }

  private pending(): PendingProjectSetup[] { return readPendingProjectSetups(this.context.globalState.get(PENDING_KEY)); }

  private isProjectWindow(project: CreatedProject): boolean {
    const folders = vscode.workspace.workspaceFolders;
    return folders?.length === 1 && folders[0].uri.toString() === vscode.Uri.file(project.directory).toString();
  }

  private resumeProjectSetup(): void {
    if (this.disposed || !vscode.workspace.isTrusted) { return; }
    const project = this.pending().find(entry => entry.installOnOpen === true && this.isProjectWindow(entry));
    if (!project) { return; }
    void this.runCreation(() => this.setupInProjectWindow(project)).catch(async error => {
      if (this.disposed || error instanceof Error && error.name === 'AbortError') { return; }
      await this.updatePending({ ...project, installOnOpen: false, error: this.errorMessage(error) });
      this.output.appendLine(`Project setup: ${String(error)}`);
      void vscode.window.showErrorMessage(t('Studio: {0}', this.errorMessage(error)));
    });
  }

  private async openProjectWindow(project: CreatedProject & Partial<PendingProjectSetup>, options?: ProjectWindowOptions): Promise<void> {
    options ??= await chooseProjectWindow();
    if (!options) { return; }
    this.creation.signal.throwIfAborted();
    await this.updatePending({ ...project, status: 'failed', installOnOpen: true, error: t('Project setup is incomplete.') });
    this.creation.signal.throwIfAborted();
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(project.directory), options);
  }

  private async setupInProjectWindow(project: PendingProjectSetup): Promise<void> {
    await this.validateCreated(project);
    this.creation.signal.throwIfAborted();
    if (!this.isProjectWindow(project)) { await this.openProjectWindow(project); return; }
    if (!vscode.workspace.isTrusted) { throw new Error(t('Trust the current workspace first.')); }
    // Consume the handoff before installation so reloads and cancelled installs require an explicit retry.
    await this.updatePending({ ...project, installOnOpen: false });
    await vscode.commands.executeCommand('studio.openStart');
    await this.install(project);
  }

  private publish(): void {
    if (this.disposed) { return; }
    const recommendations = this.recommendationsContext();
    if (!recommendations) {
      this.recommendationsAbort?.abort(); this.recommendationsKey = undefined; this.state.recommendations = undefined;
    } else if (this.recommendationsKey !== recommendations.key) {
      this.recommendationsAbort?.abort(); this.recommendationsKey = recommendations.key;
      const { provider } = recommendations;
      this.state.recommendations = { title: provider.title, openLabel: provider.openLabel, browseLabel: provider.browseLabel, items: [], message: provider.loadingMessage };
    }
    this.state.workspaceFolders = (vscode.workspace.workspaceFolders ?? []).map(({ uri, name }) => ({ uri: uri.toString(), name, path: uri.fsPath }));
    const roots = new Set(this.state.workspaceFolders.map(folder => folder.uri));
    this.state.hasWorkspace = roots.size > 0;
    this.state.workspaceOwner = this.account.workspace?.()?.owner;
    this.state.workspaceRestoring = this.account.workspaceRestoring;
    const currentUris = new Set(roots);
    if (vscode.workspace.workspaceFile) { currentUris.add(vscode.workspace.workspaceFile.toString()); }
    this.state.recent = this.state.workspaceRestoring ? [] : this.recent.getChildren().map(project => ({ ...project, current: currentUris.has(project.uri) }));
    this.state.projects = summarizeProjects(this.projects, roots, new Map(this.state.recent.map(project => [project.uri, project])));
    // Keep discovery rooted in the real folder, but key the overview and usage by the selected instance.
    const bot = !this.state.workspaceRestoring && this.projects.getFolderBotWorkspace?.();
    if (bot && bot.uri === vscode.workspace.workspaceFile?.toString() && this.state.workspaceFolders.length === 1
      && this.state.workspaceFolders[0].uri === vscode.Uri.file(bot.path).toString()) {
      this.state.workspaceFolders = [bot];
    }
    const local = new Set(this.state.projects.map(project => project.uri));
    for (const uri of this.storeUpdates.keys()) if (!local.has(uri)) this.storeUpdates.delete(uri);
    for (const project of this.state.projects) {
      const update = this.storeUpdates.get(project.uri);
      if (update?.installed === project.version) project.storeUpdate = update?.version;
    }
    this.syncOverviewStorePolling();
    const projectUris = new Set([...roots, ...this.state.projects.map(project => project.uri)]);
    this.state.pending = this.pending().flatMap(({ id, name, directory, status, stage, error, dependenciesInstalled }) => {
      const uri = vscode.Uri.file(directory).toString();
      return projectUris.has(uri) ? [{ id, name, directory, uri, status, stage, error, dependenciesInstalled }] : [];
    });
    void vscode.commands.executeCommand('studio.internalUpdateStartState', structuredClone(this.state)).then(undefined, error => this.output.appendLine(`Start page: ${String(error)}`));
    this.syncInstallationLogs(new Set(this.state.pending.map(project => project.id)));
  }

  private syncOverviewStorePolling(): void {
    const poll = !this.launchpadVisible && this.state.platform && this.state.projects.some(project => project.uri.startsWith('file:'));
    if (poll && this.overviewStoreInterval === undefined) {
      this.overviewStoreInterval = setInterval(() => {
        if (vscode.window.state?.focused !== false) void this.refresh();
      }, 60_000);
    } else if (!poll && this.overviewStoreInterval !== undefined) {
      clearInterval(this.overviewStoreInterval);
      this.overviewStoreInterval = undefined;
    }
  }

  private setLaunchpadVisible(visible: boolean): void {
    if (this.disposed || this.launchpadVisible === visible) { return; }
    this.launchpadVisible = visible;
    this.syncOverviewStorePolling();
    clearInterval(this.interval);
    if (visible) {
      void this.refresh();
      this.interval = setInterval(() => void this.refresh(), 5_000);
    }
  }

  private refresh(): Promise<void> {
    if (this.disposed) { return Promise.resolve(); }
    this.requested = true;
    if (this.refreshing) { return this.refreshing; }
    this.refreshing = (async () => {
      while (this.requested && !this.disposed) {
        this.requested = false;
        await this.recent.reconcile?.();
        if (this.disposed) { return; }
        const revision = this.revision;
        this.publish();
        const recommendations = this.launchpadVisible ? this.recommendationsContext() : undefined;
        if (recommendations) {
          const abort = new AbortController(); this.recommendationsAbort = abort;
          const force = this.forceRecommendations;
          this.forceRecommendations = false;
          const provider = recommendations.provider;
          let items: ReturnType<typeof normalizeStartRecommendations> | undefined;
          try { items = normalizeStartRecommendations((await provider.load(abort.signal, { force })).items); }
          catch { /* Keep the last successful list. */ }
          if (this.disposed) { return; }
          if (revision !== this.revision) { this.requested = true; continue; }
          if (this.launchpadVisible && this.recommendationsContext()?.key === recommendations.key && this.state.recommendations) {
            if (items) { this.state.recommendations.items = items; }
            this.state.recommendations.message = !items ? provider.unavailableMessage : items.length ? undefined : provider.emptyMessage;
            this.publish();
          }
        }
        if (this.state.platform && this.state.projects.length) {
          const projects = this.state.projects.filter(project => project.uri.startsWith('file:'));
          const updates = await Promise.all(projects.map(async project => ({ project, version: await vscode.commands
            .executeCommand<string>('studio.internalGetStoreProjectUpdate', { uri: project.uri }).then(value => value, () => undefined) })));
          if (this.disposed) return;
          if (revision === this.revision) {
            let changed = false;
            for (const { project, version } of updates) {
              const previous = this.storeUpdates.get(project.uri);
              if (previous?.version !== version || (version && previous?.installed !== project.version)) changed = true;
              if (version) this.storeUpdates.set(project.uri, { installed: project.version, version });
              else this.storeUpdates.delete(project.uri);
            }
            if (changed) this.publish();
          }
        }
        this.resumeProjectSetup();
      }
    })().catch(error => { this.output.appendLine(`Start page: ${String(error)}`); }).finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private recommendationsContext() {
    if (vscode.workspace.workspaceFolders?.length) return undefined;
    const provider = getStartRecommendationsProvider();
    if (!provider) return undefined;
    try { return { provider, key: `${provider.id}:${provider.contextKey()}` }; }
    catch { return undefined; }
  }

  private async runCreation(action: () => Promise<void>): Promise<void> {
    if (this.state.busy || !this.state.canCreate || this.disposed) { return; }
    this.state.busy = true; this.publish();
    try { await action(); }
    finally { this.state.busy = false; this.publish(); }
  }

  private create(kind: 'starter' | 'example', selector?: string): Promise<void> {
    return this.runCreation(async () => {
      let templates: ProjectCreationDialog['templates'];
      try { templates = await this.launcher.templates!(); }
      catch (error) { throw new Error(t('Could not load project templates: {0}', this.errorMessage(error)), { cause: error }); }
      if (!templates.length) throw new Error(t('No project templates are available.'));
      const request: ProjectCreationDialog = { templates, labels: startPageLabels(),
        parentDirectory: this.launcher.projectCreationDirectory ?? '', projectType: kind === 'starter' ? selector : undefined,
        templateId: kind === 'example' ? selector : undefined };
      if (kind === 'example' && !selector) { request.templateId = request.templates.find(template => template.kind === 'example')?.id; }
      const input = await vscode.commands.executeCommand<ProjectCreationDialogResult | undefined>('studio.internalShowCreateProject', request);
      if (!input) { return; }
      if (!request.templates.some(template => template.id === input.templateId)) { return; }
      const options = await chooseProjectWindow(t('Where would you like to open the new project?'));
      if (!options) { return; }
      this.creation.signal.throwIfAborted();
      const project = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Creating Project'), cancellable: false },
        () => this.launcher.createProject!(input, this.creation.signal));
      const pending = { ...project, ...(project.id ? {} : { id: globalThis.crypto.randomUUID(), projectId: '' }) };
      const owner = this.account.workspace?.()?.owner ?? null;
      await this.remember(project);
      await vscode.commands.executeCommand('studio.internalAddToWorkbench', owner, vscode.Uri.file(project.directory).toString(), false).then(undefined, () => undefined);
      await this.openProjectWindow(pending, options);
    });
  }

  private async validateCreated(project: CreatedProject & { projectId?: string }): Promise<void> {
    const manifest = JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(vscode.Uri.file(project.directory), 'steamharness.json'))));
    if ((manifest.id ?? '') !== (project.projectId ?? project.id)) { throw new Error(t('Project identity changed. Open the project folder to review it.')); }
  }

  private async install(input: PendingProjectSetup): Promise<void> {
    this.creation.signal.throwIfAborted();
    let project: PendingProjectSetup = { ...input, installOnOpen: false };
    if (project.dependenciesInstalled && this.launcher.hasProjectDependencies && !await this.launcher.hasProjectDependencies(project.directory)) {
      project.dependenciesInstalled = false;
    }
    let stage: NonNullable<PendingProjectSetup['stage']> = project.dependenciesInstalled ? 'validation' : 'dependencies';
    this.state.installing = project.id;
    this.publish();
    let completed = false;
    try {
      await this.dependencyProgress.run({ title: t('Preparing Project: {0}', project.name), directory: project.directory,
        signal: this.creation.signal, describeError: error => this.errorMessage(error),
        retry: () => vscode.commands.executeCommand('studio.retryProjectSetup', project.id),
      }, async ({ signal, report, append }) => {
        let logReady = false;
        const log = (message: string): void => {
          if (logReady) this.appendInstallationLog(message);
          else this.output.append(message);
          append(message);
        };
        try {
          await this.updatePending({ ...project, stage });
          await this.beginInstallationLog(project.id);
          logReady = true;
          log(`\nProject: ${project.name} (${project.directory})\n`);
          signal.throwIfAborted();
          if (!project.dependenciesInstalled) {
            report(t('Installing Dependencies'));
            await this.launcher.installDependencies!(project.directory, signal, log);
            signal.throwIfAborted();
            project = { ...project, dependenciesInstalled: true };
            log(`\n${t('Dependencies installed successfully.')}\n`);
            // The editor may have cached missing imports while dependencies were still installing.
            if (/\.(?:[cm]?ts|tsx)$/i.test(project.entryFile) && this.isProjectWindow(project)
              && vscode.extensions.getExtension('vscode.typescript-language-features')?.isActive) {
              void vscode.commands.executeCommand('typescript.reloadProjects').then(undefined, () => undefined);
            }
          }
          stage = 'validation';
          await this.updatePending({ ...project, stage });
          report(t('Validating Project'));
          log(`${t('Validating Project')}\n`);
          if (await this.launcher.prepareProjectTemplate?.(project.directory, signal)) {
            log(`${t('Template source matched to the installed SDK.')}\n`);
          }
          signal.throwIfAborted();
          await this.validateCreated(project);
          const inspected = await this.launcher.inspect([project.directory], { validationDetails: true });
          signal.throwIfAborted();
          const authoredId = project.projectId ?? project.id;
          // The inspector returns the directory-derived runtime identity for unregistered sources. Never persist it to the manifest.
          const local = inspected.projects.find(entry => entry.folderPath === project.directory && (!authoredId || entry.id === authoredId));
          if (!local || inspected.errors.length) { throw new Error(inspected.errors.join('\n') || t('Project validation failed')); }
          log(`${t('Project validation succeeded.')}\n`);
          const uri = vscode.Uri.file(project.directory).toString();
          await updateProjectHistory(this.context, history => ({ ...history,
            imported: rememberImportedProjects(history.imported, [{ id: local.id, name: project.name, uri }]) }));
          await this.remember({ ...project, id: authoredId });
          await vscode.commands.executeCommand('studio.refreshProjects');
          // Refresh the runnable entries before replacing the setup log with project details.
          await vscode.commands.executeCommand('studio.refreshProjectView');
        } catch (error) {
          const cancelled = this.creation.signal.aborted || error instanceof Error && error.name === 'AbortError';
          const label = stage === 'dependencies' ? t('Installing Dependencies') : t('Validating Project');
          const detail = this.errorMessage(error);
          log(`\n${t('Project setup failed at {0}: {1}', label, detail)}\n`);
          await this.updatePending({ ...project, stage, status: cancelled ? 'cancelled' : 'failed', installOnOpen: false, error: detail });
          throw error;
        } finally { await this.flushInstallationLog(); }
      });
      completed = true;
    } catch {
      // The details tab and Project Overview expose the failure and retry action.
      return;
    } finally {
      this.state.installing = undefined;
      if (!completed) this.publish();
    }
    await this.updatePending(undefined, project.id);
  }

  private async updatePending(project?: PendingProjectSetup, removeId = project?.id): Promise<void> {
    await this.context.globalState.update(PENDING_KEY, [...this.pending().filter(entry => entry.id !== removeId), ...(project ? [project] : [])]);
    this.publish();
  }

  private appendInstallationLog(message: string): void {
    if (!this.installationLog) return;
    this.output.append(message);
    this.installationLog.text = (this.installationLog.text + message).slice(-INSTALL_LOG_LIMIT);
    this.logDirty = true;
    this.logTimer ??= setTimeout(() => { void this.flushInstallationLog(); }, 150);
  }

  private installationLogUri(id: string): vscode.Uri {
    return vscode.Uri.joinPath(this.context.globalStorageUri, 'project-setup', id, 'installation.log');
  }

  private async readInstallationLog(uri: vscode.Uri): Promise<string> {
    try { return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)).slice(-INSTALL_LOG_LIMIT); }
    catch (error) { if ((error as { code?: string }).code !== 'FileNotFound') throw error; return ''; }
  }

  private syncInstallationLogs(ids: Set<string>): void {
    for (const id of this.setupLogReads.keys()) if (!ids.has(id)) this.setupLogReads.delete(id);
    for (const id of ids) {
      if (this.setupLogReads.has(id)) continue;
      if (this.installationLog?.id === id) {
        this.setupLogReads.set(id, undefined);
        this.publishInstallationLog(id, this.installationLog.text);
        continue;
      }
      const read = this.readInstallationLog(this.installationLogUri(id));
      this.setupLogReads.set(id, read);
      void read.then(log => {
        if (this.setupLogReads.get(id) === read) this.publishInstallationLog(id, log);
      }, error => {
        if (!this.disposed && this.setupLogReads.get(id) === read) this.output.appendLine(`Project setup log: ${String(error)}`);
      });
    }
  }

  private publishInstallationLog(id: string, log: string): void {
    if (this.disposed || !this.setupLogReads.has(id)) return;
    // A slow disk read must not replace newer output from the active setup.
    this.setupLogReads.set(id, undefined);
    void vscode.commands.executeCommand('studio.internalUpdateProjectSetupLog', id, log).then(undefined, () => undefined);
  }

  private async beginInstallationLog(id: string): Promise<void> {
    await this.flushInstallationLog();
    const directory = vscode.Uri.joinPath(this.context.globalStorageUri, 'project-setup', id);
    await vscode.workspace.fs.createDirectory(directory);
    const uri = this.installationLogUri(id);
    this.installationLog = { id, uri, text: await this.readInstallationLog(uri) };
    await this.context.globalState.update(LAST_SETUP_KEY, id);
  }

  private flushInstallationLog(): Promise<void> {
    clearTimeout(this.logTimer); this.logTimer = undefined;
    if (this.logDirty && this.installationLog) {
      const { id, uri, text } = this.installationLog;
      const content = new TextEncoder().encode(text);
      this.logDirty = false;
      this.publishInstallationLog(id, text);
      this.logWrites = this.logWrites.then(() => vscode.workspace.fs.writeFile(uri, content))
        .catch(error => { this.output.appendLine(`Project setup log: ${String(error)}`); });
    }
    return this.logWrites;
  }

  private errorMessage(error: unknown): string {
    const code = (error as { code?: string } | null)?.code;
    if (code === 'invalid-name') { return t('Choose a valid folder name without path separators or reserved characters.'); }
    if (code === 'directory-exists') { return t('The project folder already exists. Choose another name.'); }
    if (code === 'invalid-parent') { return t('Choose an existing parent folder.'); }
    if (code === 'invalid-id') { return t('The Server returned an invalid project ID.'); }
    if (code === 'identity-changed') { return t('Project identity changed. Open the project folder to review it.'); }
    if (code === 'invalid-version') { return t('The project template requires exact published dependency versions.'); }
    if (code === 'npm-runtime-unavailable') { return t('Could not find a common stable Core and CLI version on npm. Check your connection and retry.'); }
    if (code === 'runtime-packages-unavailable') { return t('The bundled Core and CLI packages are missing or damaged. Rebuild the local packages or repair this Studio installation.'); }
    if (code === 'package-manager-missing') { return t('Install pnpm or npm, then retry dependency installation.'); }
    if (code === 'package-manager-timeout') { return t('Dependency installation timed out. Review the installation log and retry.'); }
    return error instanceof Error ? error.message : String(error);
  }

  dispose(): void {
    clearInterval(this.overviewStoreInterval);
    this.disposed = true; ++this.revision; this.creation.abort();
    this.setupLogReads.clear();
    this.recommendationsAbort?.abort();
    clearTimeout(this.timer); clearTimeout(this.logTimer); clearInterval(this.interval);
    void this.flushInstallationLog();
    for (const subscription of this.subscriptions) { subscription.dispose(); }
  }
}
