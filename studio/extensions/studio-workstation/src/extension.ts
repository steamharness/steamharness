import { projectPresentation, type ProjectListingPresentation } from "@steamharness/project-card-metadata/presentation";
import './localization-host';
import { t } from './localization';
import * as vscode from 'vscode';
import { applyRecentMetadata, projectId, rememberImportedProjects, wasImportedFromStore, projectTypeIcons, readRecentProjects, rememberProjects, setProjectPinned, type ImportedProject, type RecentProject } from './projects';
import { ProjectIcons } from './project-icons';
import { activateProject } from './workflow';
import type { Launcher } from './workflow-cli-types';
import { activateProjectAccount, type AccountController } from './workflow-auth';
import { activateDocumentPreviews } from './document-preview';
import { StudioStartController } from './start-page';
import { activateStudioServices } from './studio-services';
import { registerRemoteProjectLibrary } from './remote-project-library';
import { registerHostedServices } from './hosted-services';
import { openProjectFolder } from './project-window';
import { bindProjectHistory, continueSignInFolder, isMissingProject, pruneMissingProjectHistory, readProjectHistory, recentFolder, updateProjectHistory } from './project-history';
import { ProjectSidebar } from './project-sidebar';
import { ProjectDependencyProgress } from './project-dependency-progress';

class RecentProjectsProvider {
  private readonly change = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.change.event;
  private snapshot = '';

  constructor(private readonly context: vscode.ExtensionContext, private readonly icons: ProjectIcons, private readonly shared: () => boolean) {}
  async reconcile(): Promise<void> {
    await pruneMissingProjectHistory(this.context);
    const snapshot = JSON.stringify(readProjectHistory(this.context));
    if (snapshot !== this.snapshot) { this.snapshot = snapshot; this.refresh(); }
  }
  refresh(): void { this.change.fire(); }
  dispose(): void { this.change.dispose(); }
  getChildren(): RecentProject[] {
    const history = readProjectHistory(this.context);
    const projects = new Map(history.recent.map(project => [project.uri, project]));
    if (this.shared()) for (const project of history.imported) {
      if (!projects.has(project.uri)) projects.set(project.uri, { uri: project.uri, label: project.name, kind: 'folder', lastOpened: 0 });
    }
    this.icons.watchLibraryManifests(projects.values());
    return [...projects.values()].map(project => {
      const row = { ...project, ...(project.kind === 'folder' ? this.icons.metadata(project.uri) : undefined) };
      return { ...row, storeImported: wasImportedFromStore(history.imported, row.uri, row) };
    });
  }

  getTreeItem(project: RecentProject): vscode.TreeItem {
    const item = new vscode.TreeItem(project.label);
    item.contextValue = 'studio.recentProject';
    item.resourceUri = vscode.Uri.parse(project.uri);
    item.description = [project.version, item.resourceUri.fsPath].filter(Boolean).join(' \u00b7 ');
    item.tooltip = [project.label, project.version, item.resourceUri.fsPath].filter(Boolean).join('\n');
    item.iconPath = project.avatarUrl ? vscode.Uri.parse(project.avatarUrl) : new vscode.ThemeIcon(project.projectType ? projectTypeIcons[project.projectType] : project.kind === 'workspace' ? 'file-submodule' : 'folder');
    item.command = { command: 'studio.openRecentProject', title: t('Open Project'), arguments: [project] };
    return item;
  }
}

export async function activate(
  context: vscode.ExtensionContext,
  runtime?: Launcher,
  suppliedAccount?: AccountController,
  services?: typeof import('./services/activate').activateServices,
): Promise<void> {
  activateDocumentPreviews(context);
  const account = suppliedAccount ?? await activateProjectAccount(context);
  registerHostedServices(context);
  const output = vscode.window.createOutputChannel('Studio');
  const launcher = runtime ?? {
    available: false,
    inspect: async () => ({ projects: [], errors: [] }),
    inspectAssistant: async () => ({ projects: [], errors: [] }),
    start: async () => { throw new Error('Workflow requires a local or remote Node extension host.'); },
    cliEntry: async () => { throw new Error('Workflow requires a Node extension host.'); },
    dispose: () => undefined,
  };
  bindProjectHistory(context, () => account.workspace());
  const icons = new ProjectIcons(launcher, message => output.appendLine(message), [], () => readProjectHistory(context).imported);
  const recent = new RecentProjectsProvider(context, icons, () => !!account.workspace());
  account.continueSignInFolder = (guest, uri) => {
    const target = account.workspace();
    if (!target) return;
    void continueSignInFolder(context, guest, uri, launcher.isBuiltinProjectDirectory, folder => icons.inspect(folder)).then(async accepted => {
      if (!accepted || account.workspace() !== target) return;
      recent.refresh();
      await vscode.commands.executeCommand('studio.internalResumeSignInFolder', target.owner, uri);
    }).catch(error => output.appendLine(`Sign-in folder: ${String(error)}`));
  };
  context.subscriptions.push(recent.onDidChangeTreeData(() => account.refreshProjectDependencies()));
  const recentLimit = () => account.workspace() ? 50 : vscode.workspace.getConfiguration('studio').get<number>('recentProjects.limit', 12);
  context.subscriptions.push(output, recent, icons, icons.onDidChange(updates => {
    recent.refresh();
    void updateProjectHistory(context, history => ({ ...history, recent: applyRecentMetadata(history.recent, updates) }))
      .catch(error => output.appendLine(`Recent project icons: ${String(error)}`));
  }));

  const register = <Args extends unknown[]>(id: string, callback: (...args: Args) => unknown): void => {
    context.subscriptions.push(vscode.commands.registerCommand(id, async (...args: Args) => {
      try {
        return await callback(...args);
      } catch (error) {
        output.appendLine(`[${id}] ${String(error)}`);
        await vscode.window.showErrorMessage(t('Studio: {0}', error instanceof Error ? error.message : String(error)));
      }
    }));
  };

  const saveRecent = async (update: (previous: RecentProject[]) => RecentProject[], forgetRemoved = false): Promise<void> => {
    await updateProjectHistory(context, history => {
      const next = update(history.recent), retained = new Set(next.map(project => project.uri));
      const removed = new Set(forgetRemoved ? history.recent.filter(project => !retained.has(project.uri)).map(project => project.uri) : []);
      return { recent: next, imported: history.imported.filter(project => !removed.has(project.uri)) };
    });
    recent.refresh();
  };

  const rememberCurrentWorkspace = async (): Promise<void> => {
    await account.waitForWorkspaceAccount();
    const now = Date.now();
    const opened: RecentProject[] = (vscode.workspace.workspaceFolders ?? [])
      .filter(folder => ['file', 'vscode-remote'].includes(folder.uri.scheme) &&
        (folder.uri.scheme !== 'file' || !launcher.isBuiltinProjectDirectory?.(folder.uri.fsPath)))
      .map((folder) => ({ uri: folder.uri.toString(), label: folder.name, kind: 'folder', lastOpened: now }));
    const workspaceFile = vscode.workspace.workspaceFile;
    if (workspaceFile && ['file', 'vscode-remote'].includes(workspaceFile.scheme)) {
      opened.unshift({
        uri: workspaceFile.toString(),
        label: (workspaceFile.path.split('/').at(-1) ?? t('Workspace')).replace(/\.code-workspace$/, ''),
        kind: 'workspace',
        lastOpened: now,
      });
    }
    if (opened.length) await saveRecent(previous => rememberProjects(previous, opened, recentLimit()));
  };

  register('studio.internalSetLibraryPinned', async (expectedOwner: string | null, record: RecentProject, pinned: boolean, fromUri?: string) => {
    const holder = account.workspace();
    if ((holder?.owner ?? null) !== expectedOwner || typeof pinned !== 'boolean' || !readRecentProjects([record]).length
      || record.uri.length > 16_384 || record.label.length > 4096) return false;
    const uri = vscode.Uri.parse(record.uri, true);
    if (!uri.path.startsWith('/') || uri.query || uri.fragment || (holder && (uri.scheme !== 'file' || uri.authority))
      || (uri.scheme === 'file' && launcher.isBuiltinProjectDirectory?.(uri.fsPath))) return false;
    const input = { uri: uri.toString(), label: record.label, kind: record.kind, lastOpened: record.lastOpened,
      ...(record.managed === true && { managed: true as const }) };
    await updateProjectHistory(context, history => {
      if (fromUri !== undefined) {
        const old = history.recent.find(row => row.uri === fromUri);
        if (!pinned || !old?.pinnedAt || old.uri === input.uri) return history;
        const moved = setProjectPinned(history.recent, input, true, old.pinnedAt);
        return { ...history, recent: moved.filter(row => row.uri !== old.uri) };
      }
      return { ...history, recent: setProjectPinned(history.recent, input, pinned, Date.now(), recentLimit()) };
    });
    if (holder !== account.workspace()) return false;
    recent.refresh();
    return true;
  });
  register('studio.internalEditWorkspaceHistory', async (owner: string | null, action: 'import' | 'remove', uris: string[], store?: { projectId: string; version: string; entryId: string; releaseId: string }) => {
    const holder = account.workspace();
    if (store && (action !== 'import' || !Array.isArray(uris) || uris.length !== 1 || !projectId(store.projectId) || !projectId(store.entryId) || !projectId(store.releaseId))) return false;
    if ((holder?.owner ?? null) !== owner || (!holder && action !== 'remove' && !store) || !Array.isArray(uris) || !['import', 'remove'].includes(action)) return false;
    const rows: RecentProject[] = [];
    for (const raw of uris.slice(0, 50)) {
      if (typeof raw !== 'string' || raw.length > 16384) continue;
      const uri = vscode.Uri.parse(raw);
      if ((holder ? uri.scheme !== 'file' || uri.authority : !['file', 'vscode-remote'].includes(uri.scheme)) || uri.query || uri.fragment) continue;
      if (action === 'import') {
        if (launcher.isBuiltinProjectDirectory?.(uri.fsPath)) continue;
        try { if (!((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.Directory)) continue; }
        catch (error) { if (isMissingProject(error)) continue; throw error; }
      }
      rows.push(recentFolder(uri));
    }
    if (!rows.length || account.workspace() !== holder) return false;
    const selected = new Set(rows.map(row => row.uri));
    let installation: ImportedProject | undefined;
    if (store) {
      const uri = vscode.Uri.parse(rows[0].uri);
      if (uri.scheme !== 'file' || uri.authority) return false;
      const local = await icons.inspect(uri);
      if (account.workspace() !== holder || local.projectId !== store.projectId || local.version !== store.version || !local.version || !['download', 'release'].includes(local.distribution ?? '')) return false;
      rows[0].label = local.projectName || rows[0].label;
      installation = { uri: rows[0].uri, id: local.projectId, name: rows[0].label, version: local.version, storeRelease: { entryId: store.entryId, releaseId: store.releaseId } };
      if (!holder) await vscode.commands.executeCommand('_workbench.addToRecentlyOpened', { type: 'folder', uri, label: rows[0].label });
      if (account.workspace() !== holder) return false;
    }
    await updateProjectHistory(context, history => action === 'import'
      ? { recent: rememberProjects(history.recent, rows, 50), imported: installation ? rememberImportedProjects(history.imported, [installation]) : history.imported }
      : { recent: history.recent.filter(row => !selected.has(row.uri)), imported: history.imported.filter(row => !selected.has(row.uri)) });
    recent.refresh();
    return account.workspace() === holder;
  });

  register('studio.openFolder', async () => {
    const folders = await vscode.window.showOpenDialog({
      canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: t('Open Project'),
    });
    if (folders?.[0]) {
      await openProjectFolder(folders[0]);
    }
  });
  register('studio.openWorkspace', async () => {
    const files = await vscode.window.showOpenDialog({
      canSelectFolders: false, canSelectFiles: true, canSelectMany: false,
      filters: { [t('Workspace')]: ['code-workspace'] }, openLabel: t('Open Workspace'),
    });
    if (files?.[0]) {
      await openProjectFolder(files[0]);
    }
  });
  register('studio.openRecentProject', async (project?: RecentProject) => {
    if (!project || !readRecentProjects([project]).length) {
      return;
    }
    const uri = vscode.Uri.parse(project.uri);
    try {
      await vscode.workspace.fs.stat(uri);
    } catch (error) {
      if (!isMissingProject(error)) { throw error; }
      await saveRecent(previous => previous.filter(entry => entry.uri !== project.uri || entry.pinnedAt), true);
      return;
    }
    await openProjectFolder(uri);
  });
  register('studio.removeRecentProject', async (project?: RecentProject, expectedOwner?: string | null) => {
    if (!project || !readRecentProjects([project]).length) {
      return;
    }
    const remove: vscode.MessageItem = { title: t('Remove from Recent Projects') };
    const holder = account.workspace();
    if (expectedOwner !== undefined && (holder?.owner ?? null) !== expectedOwner) return false;
    const answer = await vscode.window.showWarningMessage(t('Remove "{0}" from recent projects?', project.label), {
      modal: true,
      detail: t('This only removes the recent entry. The project files and current workspace will not be affected.'),
    }, remove, { title: t('Cancel'), isCloseAffordance: true });
    if (answer === remove && holder === account.workspace()) {
      await updateProjectHistory(context, history => ({ recent: history.recent.filter(entry => entry.uri !== project.uri),
        imported: history.imported.filter(entry => entry.uri !== project.uri) }));
      recent.refresh();
      return true;
    }
    return false;
  });
  register('studio.clearRecentProjects', async () => {
    const holder = account.workspace();
    const clear = t('Clear');
    const answer = await vscode.window.showWarningMessage(t('Clear recent projects?'), { modal: true }, clear);
    if (answer === clear && holder === account.workspace()) {
      if (holder) {
        await updateProjectHistory(context, history => {
          const pins = history.recent.filter(row => row.pinnedAt), keep = new Set(pins.map(row => row.uri));
          return { recent: pins, imported: history.imported.filter(row => keep.has(row.uri)) };
        });
        recent.refresh();
      } else await saveRecent(rows => rows.filter(row => row.pinnedAt), true);
    }
  });
  register('studio.internalReadPublishedProjects', async (ids: string[]) => {
    const installs = readProjectHistory(context).imported.filter(project => ids.includes(project.id) && project.storeRelease);
    if (!installs.length) return {};
    const entries = [...new Set(installs.map(project => project.storeRelease!.entryId))];
    const records = await vscode.commands.executeCommand<Record<string, ProjectListingPresentation & {coverKey?: string; developerName?: string}>>('studio.internalReadListingAppearance', entries).then(value => value, () => undefined);
    if (!records) return undefined;
    return Object.fromEntries(installs.flatMap(project => {
      const listing = records[project.storeRelease!.entryId];
      if (!listing) return [];
      const display = projectPresentation('', listing.projectCard, 'workflow', listing);
      return [[project.id, {name:display.name, developerName:listing.developerName, avatarUrl:display.avatarUrl, accentColor:display.projectCard.iconBackgroundColor,
        backgroundColor:display.backgroundColor, coverKey:listing.coverKey}]];
    }));
  });
  register('studio.internalDetectProjectTypes', async (uris: string[]) => {
    const holder = account.workspace();
    const rows = await icons.resolveMany(Array.isArray(uris) ? uris.filter(uri => typeof uri === 'string').slice(0, 500) : []);
    if (account.workspace() !== holder) return [];
    const imports = readProjectHistory(context).imported;
    return rows.map(row => ({ ...row, storeImported: wasImportedFromStore(imports, row.uri, row) }));
  });
  const listBuiltinProjectDirectories = launcher.listBuiltinProjectDirectories;
  register('studio.internalResolveLibraryPreviewProject', async (owner: string, raw: string, builtin: boolean) => {
    await account.waitForWorkspaceAccount();
    const holder = account.workspace();
    if (!holder || holder.owner !== owner || typeof raw !== 'string') return;
    const uri = vscode.Uri.parse(raw, true);
    if (uri.scheme !== 'file' || uri.query || uri.fragment) return;
    if (builtin) {
      const library = await listBuiltinProjectDirectories?.();
      if (account.workspace() !== holder || !library) return;
      return library.directories.some(directory => vscode.Uri.file(directory).toString() === raw)
        ? { uri: raw, path: uri.fsPath, kind: 'folder', name: '', builtin: true } : library.pending || library.incomplete ? undefined : null;
    }
    const member = () => {
      const history = holder.readHistory();
      const recent = history.recent.find(row => row.uri === raw);
      if (recent) return recent;
      const imported = history.imported.find(row => row.uri === raw);
      return imported && { kind: 'folder' as const, label: imported.name };
    };
    const row = member();
    if (!row) return null;
    const project = { uri: raw, kind: row.kind, path: uri.fsPath, name: row.label };
    if (row.kind !== 'folder') return project;
    // A preview click must use today's declaration, not a cached distribution or another project's scan.
    try {
      const metadata = await icons.inspect(uri);
      if (account.workspace() !== holder) return;
      return member() ? { ...project, ...metadata, storeImported: wasImportedFromStore(holder.readHistory().imported, raw, metadata), name: metadata.projectName || row.label } : null;
    } catch (error) {
      if (account.workspace() !== holder) return;
      if (!isMissingProject(error)) throw error;
      return member() ? project : null; // Let the normal open flow offer Locate.
    }
  });
  if (listBuiltinProjectDirectories) {
    let recovery: { workspace: ReturnType<typeof account.workspace>; until: number } | undefined;
    context.subscriptions.push(vscode.commands.registerCommand('studio.internalListBuiltinProjects', async () => {
      await account.waitForWorkspaceAccount();
      const workspace = account.workspace();
      const { directories, pending, incomplete } = await listBuiltinProjectDirectories().catch(() => ({ directories: [], pending: false, incomplete: true }));
      const projects = await icons.resolveBuiltinProjects(directories);
      if (workspace !== account.workspace()) return { projects: [], pending: true };
      // Both launchpads keep previews and rescan pending libraries. Bound
      // recovery so a damaged installation cannot keep startup pending forever.
      if (!incomplete && projects.length === directories.length) recovery = undefined;
      else if (!recovery || recovery.workspace !== workspace) {
        recovery = { workspace, until: Date.now() + 30_000 };
        output.appendLine('Built-in project scan incomplete; retrying.');
      }
      return { projects, pending: !!pending || !!recovery && Date.now() < recovery.until };
    }));
  }
  const readLibraryActivity = launcher.readLibraryActivity;
  if (readLibraryActivity) {
    context.subscriptions.push(vscode.commands.registerCommand('studio.internalReadLibraryActivity', readLibraryActivity));
  }
  if (launcher.readProjectUsage) {
    context.subscriptions.push(vscode.commands.registerCommand('studio.internalProjectUsage', launcher.readProjectUsage));
  }
  if (launcher.readProjectRuntimeDependencies) {
    context.subscriptions.push(vscode.commands.registerCommand('studio.internalProjectRuntimeDependencies', launcher.readProjectRuntimeDependencies));
  }
  if (launcher.openBotCredentials) {
    context.subscriptions.push(vscode.commands.registerCommand('studio.internalOpenBotCredentials', launcher.openBotCredentials));
  }
  let syncResources: (() => Promise<void>) | undefined;
  register('studio.refreshProjects', async () => {
    await recent.reconcile(); icons.refresh(); recent.refresh();
    await syncResources?.();
  });
  register('studio.newFile', async () => {
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument());
  });
  register('studio.openTerminal', () => {
    const name = vscode.workspace.getConfiguration('studio').get<string>('terminal.name', 'Studio');
    vscode.window.createTerminal({ name }).show();
  });
  register('studio.runTask', () => vscode.commands.executeCommand('workbench.action.tasks.runTask'));

  const refreshWorkspace = (): void => {
    void rememberCurrentWorkspace().catch((error) => output.appendLine(`Recent projects: ${String(error)}`));
  };
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(refreshWorkspace),
    account.onDidChange(() => recent.refresh()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('studio.recentProjects.limit')) {
        refreshWorkspace();
      }
    }),
  );
  const sidebar = new ProjectSidebar(context, launcher, output);
  account.setProjectSidebar(sidebar);
  const remoteProjects = registerRemoteProjectLibrary(context, vscode, account);
  await activateStudioServices(context, output, account, sidebar, {
    inspect: (paths, options) => launcher.inspect(paths, options),
    start: (...args) => launcher.start(...args),
    localAssistantDirectory: launcher.localAssistantDirectory,
    readProjectDeclaration: launcher.readProjectDeclaration,
    reidentifyInstalledProject: launcher.reidentifyInstalledProject,
    listStoreInstallations: entryId => readProjectHistory(context).imported
      .filter(project => project.storeRelease?.entryId === entryId && project.uri.startsWith('file:'))
      .map(project => vscode.Uri.parse(project.uri).fsPath),
    packProject: launcher.packProject,
    prepareDownloadedProject: launcher.prepareDownloadedProject,
    readSidebarEntries: launcher.readSidebarEntries,
    async avatar(uri) { return (await icons.resolveMany([uri]))[0]?.avatarUrl; },
    libraryIdentity: (uri, projectId, entryId) => icons.folderBotIdentity(uri, projectId, entryId),
    recentFolderUris: () => readProjectHistory(context).recent.filter(project => project.kind === 'folder' && project.uri.startsWith('file:')).map(project => project.uri),
  }, remoteProjects, services);
  const accountReady = account.waitForWorkspaceAccount();
  const restoreRecent = () => recent.reconcile().then(rememberCurrentWorkspace).catch(error => output.appendLine(`Recent projects: ${String(error)}`));
  if (accountReady) void accountReady.then(restoreRecent);
  else await restoreRecent();
  const dependencyProgress = new ProjectDependencyProgress();
  context.subscriptions.push(dependencyProgress);
  const workflows = await activateProject(context, launcher, output, account, icons, sidebar, dependencyProgress);
  let resourceTimer: ReturnType<typeof setTimeout> | undefined;
  syncResources = async () => { clearTimeout(resourceTimer); await workflows.refreshResources?.(); };
  const scheduleResources = () => {
    clearTimeout(resourceTimer);
    resourceTimer = setTimeout(() => void syncResources?.().catch(error => output.appendLine(String(error))), 200);
  };
  context.subscriptions.push(recent.onDidChangeTreeData(scheduleResources),
    vscode.window.onDidChangeWindowState(state => { if (state.focused) scheduleResources(); }),
    { dispose() { clearTimeout(resourceTimer); syncResources = undefined; } });
  context.subscriptions.push(new StudioStartController(context, launcher, account, { ...workflows, getFolderBotWorkspace: () => sidebar.folderBotWorkspace }, recent,
    project => saveRecent(previous => rememberProjects(previous, [{ uri: vscode.Uri.file(project.directory).toString(), label: project.name, kind: 'folder', lastOpened: Date.now() }],
      recentLimit())), output, dependencyProgress));
  output.appendLine(`Studio ${context.extension.packageJSON.version} activated.`);
}
