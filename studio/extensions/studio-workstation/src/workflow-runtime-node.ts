import { LocalNotifications, runNoticeScope, runProjectNoticeId } from './notification-store';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createProjectCliEnvironment, prepareProjectDistributionCli } from './workflow-cli-process';
import { t } from './localization';
import { AggregateWebHostPool } from './workflow-host-pool';
import { ProjectDependencies } from './project-dependencies-node';
import { ProjectExecutionHost } from './project-execution-host';
import * as vscode from 'vscode';
import * as path from 'node:path';
import { userHomeDirectory } from '@steamharness/project-manifest/filesystem';
import { readFile, realpath, stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createHmac, randomUUID } from 'node:crypto';
import { inspectProjectCli, resolveProjectCli, startProjectCli, requestProjectCliConfiguration, type StudioControlConfiguration } from './workflow-cli-process';
import type { Launcher, WebSession } from './workflow-cli-types';
import { startLegacyLocalFrame } from './workflow-legacy-frame';
import { readUserSettings, USER_PERMISSION_SETTING } from './user-settings';
import type { AccountController } from './workflow-auth';
import { assistantDependencySources, prepareAssistantApplication, prepareAnalysisApplication, prepareBuiltinApplication, ANALYSIS_PROJECT_ID } from './assistant-application';
import { assistantResourceProjects, assistantWorkspaceAvailable, createAssistantProject, DEVELOPER_ASSISTANT_PROJECT_ID } from './assistant-workspace';
import type { Project } from './workflow-types';
import { createStudioControlHandler, STUDIO_CONTROL_ENTRY_ID, studioControlWorkspaceAvailable } from './studio-control';
import type { StoreControlServices } from './services/store-control';
import { startStudioControlBridge, type StudioControlBridge } from './studio-control-bridge';
import { createStudioAnalysisHandler, studioAnalysisProjects } from './studio-analysis';
import { createImportRuntimePreparer, hasImportedRuntime } from './project-import-runtime-node';
import { projectTemplatesRuntime, reidentifyInstalledProject, installProjectDependencies, installBundledProjectDependencies, defaultProjectParentDirectory } from './project-create-node';
import { inspectRuntimeDependencies, replaceRuntimeDependencies } from './project-runtime-dependencies-node';
import { createRuntimeNpmLatest } from './project-runtime-npm-node';
import { studioProjectRuntime, studioRuntimeArchives } from './studio-project-runtime-node';
import { configuredNodeRuntime } from './node-runtime-configuration';
import { nodeRuntimeEnvironment } from './node-runtime';
import type { ProjectType } from './projects';
import { ProjectServerClient } from './steamharness-server-projects';
import { readStudioKanbanDiagnostics, type StudioKanbanHost } from './studio-kanban';
import type { Connection } from './workflow-auth-client';
import { readSidebarProjectEntries } from './project-sidebar-node';
import { readRunningLibraryProjects } from './library-activity';
import { ProjectUsageService } from './project-usage-service';
import type { ManagedUsageTarget } from './project-usage-types';
import { usingStudioWeb, studioPreview } from './remote-access-node';
import { WorkflowScheduleRuntime } from './workflow-schedule-runtime';
import { openProjectSchedules } from './workflow-schedule-view';
import { createBotCredentialInteraction } from './bot-credentials';
import { parseBotCredentialUse } from '../../../../core/src/types/bot-credential-use';
import { registerDesktopCredentialManager } from './desktop-bot-credential-manager';
import { canAccessBotCredentialStorage } from './bot-credential-metadata';
import { createBotCredentialTargetResolver } from './bot-credential-list';
import { registerWebBotCredentialManagement } from './bot-credential-management';
import { registerBotManagementView } from './bot-management-view';
import { ChatArchiveService } from './chat-archive-service';
import { createBotChatRuntime } from './bot-chat-runtime';
import { localAccountDirectory, localDataHome, localProjectDirectory, prepareLocalDirectory, readProjectDeclarationFromDirectory } from '@steamharness/project-manifest/node';
import { PROJECT_UUID_PATTERN } from '@steamharness/project-manifest';
import type { AccountWorkspace } from './account-workspace-data';
import { readProjectHistory } from './project-history';
import { ProjectProcessManager } from './workflow-process-client';
import { permissionTarget as identifyProject, projectAccess } from './project-access-node';
import { liveDirectoryId } from './project-grant-identity-node';
import { FolderBotStore } from './services/folder-bot-store';
import { backgroundModels } from './services/background-models';

interface RuntimeScope {
  projectHost?: ProjectExecutionHost;
  workspace?: AccountWorkspace;
  data: string;
  lifetime: AbortController;
  usage: ProjectUsageService;
  schedules?: WorkflowScheduleRuntime;
  processes?: ProjectProcessManager;
}

export function createProjectRuntime(context: vscode.ExtensionContext, account: AccountController, store?: StoreControlServices): Launcher {
  const sessions = new Map<WebSession, Awaited<ReturnType<typeof projectAccess>> | undefined>();
  const kanbanSessions = new Map<WebSession, StudioKanbanHost>();
  const controller = new AbortController();
  const authRoot = path.join(localDataHome(), 'hosts', randomUUID(), 'isolated-auth');
  const browser = usingStudioWeb();
  let runtimeRefresh: ReturnType<typeof setTimeout> | undefined;
  const hosts = new AggregateWebHostPool(session => {
    if (session.ready.studioRuntimeRefreshVersion !== 1) return;
    session.onReconnect?.(() => {
      clearTimeout(runtimeRefresh);
      runtimeRefresh = setTimeout(() => {
        if (controller.signal.aborted) return;
        void vscode.commands.executeCommand('studio.refreshProjectView').then(undefined, () => undefined);
        if (vscode.extensions.getExtension('vscode.typescript-language-features')?.isActive) {
          void vscode.commands.executeCommand('typescript.reloadProjects').then(undefined, () => undefined);
        }
      }, 250);
    });
  });
  let settingsTimer: ReturnType<typeof setTimeout> | undefined;
  const settingsSnapshot = () => readUserSettings(
    account.getUserAgentModels?.(),
    account.getUserAgentModelAttributes?.(),
    account.getUserAgentUnavailableSystemModels?.(),
  );
  const syncUserSettings = () => {
    clearTimeout(settingsTimer);
    settingsTimer = setTimeout(() => {
      try {
        const settings = settingsSnapshot();
        for (const [session, access] of sessions) session.updateUserSettings(access ? access.settings(settings) : readUserSettings([]));
      }
      catch (error) { void vscode.window.showErrorMessage(String(error instanceof Error ? error.message : error)); }
    }, 50);
  };
  const userSettingsChanged = vscode.workspace.onDidChangeConfiguration(event => {
    if (!event.affectsConfiguration(USER_PERMISSION_SETTING)) { return; }
    syncUserSettings();
  });
  const userModelsChanged = account.onDidChangeUserModels?.(syncUserSettings);
  const focusListeners = new Set<() => void>();
  const windowFocusChanged = vscode.window?.onDidChangeWindowState?.(state => {
    if (state.focused) for (const listener of focusListeners) listener();
  });
  const windowFocus = {
    focused: () => vscode.window?.state?.focused === true,
    onDidFocus: (listener: () => void) => {
      focusListeners.add(listener);
      return () => { focusListeners.delete(listener); };
    },
  };
  const preparedAssistants = new Map<string, { root: string; liveId: string }>();
  const permissionTarget = (directory:string, id:string, name:string, instance?:Project['folderBot']) =>
    identifyProject(directory,id,name,instance,root => {
      const uri = vscode.Uri.file(root).toString();
      return account.workspace?.()?.readHistory().imported.find(item => item.uri === uri && item.id === id);
    }, async (root, liveId) => {
      const data = currentData();
      const prepared = preparedAssistants.get(data);
      if (!instance || prepared?.root !== root || prepared.liveId !== liveId || directory !== root) return false;
      const bot = await new FolderBotStore(path.join(data, 'folder-bots')).read(instance.id);
      return bot?.source.kind === 'assistant' && bot.directory === instance.directory && currentData() === data;
    });
  if (account.grants) account.grants.onRequest = (target,capability)=>{
    const store=new LocalNotifications(currentData()), topic='grant:'+randomUUID();
    try {
      store.add({key:topic,topic,kind:'permission',detail:target.name+' · '+capability,target:{type:'permissions'}});
      return ()=>{try{store.resolve(topic);}catch{ /* authorization is independent of inbox storage */ }};
    } catch { return undefined; }
  };
  account.authorizeBackgroundModels = async (project, signal, interactive, selection) => {
    if (backgroundModels(project, [], selection)?.size === 0) return true;
    if (!account.grants) return false;
    await account.loadUserModels();
    const target = await permissionTarget(project.folderPath, project.id, project.name, project.folderBot);
    const required = backgroundModels(project, account.getUserAgentModels(), selection);
    if (!required || !interactive && required.has('system') && !account.getAiConnection()) return false;
    if (!await account.grants.allows(target, 'background', interactive, signal, true)) return false;
    for (const capability of required) {
      if (!await account.grants.allows(target, capability, interactive, signal, true)) return false;
    }
    return true;
  };
  const attachAccess = async (session: WebSession, project: Pick<Project,'id'|'folderPath'|'name'|'folderBot'>, background: boolean, trustedBuiltin: boolean, signal: AbortSignal,
    disconnectWebApp?: () => void) => {
    if (session.ready.projectAuthorizationProtocolVersion !== 1) {
      if (session.ready.userSettingsProtocolVersion === 1) {
        session.updateUserSettings(readUserSettings([]));
        sessions.set(session, undefined);
        void session.closed.then(() => sessions.delete(session));
      }
      return;
    }
    const identify = () => permissionTarget(project.folderPath,project.id,project.name || path.basename(project.folderPath),project.folderBot);
    const target = await identify();
    const access = await projectAccess({target, grants:account.grants, trustedBuiltin, background, signal,
      onRotation: (capability,connections) => {
        if (signal.aborted || !sessions.has(session)) return;
        if (!capability || capability === 'account') disconnectWebApp?.();
        if (capability !== 'custom') session.updateAuth(...connections);
        if (!capability || capability === 'custom' || capability === 'background') syncUserSettings();
      },
      current: async () => vscode.workspace.isTrusted && JSON.stringify(await identify()) === JSON.stringify(target)});
    sessions.set(session,access);
    void session.closed.then(() => { sessions.delete(session); access.close(); });
    session.updateUserSettings(access.settings(settingsSnapshot()));
    return access;
  };
  const selectedRuntime = () => configuredNodeRuntime(context.globalStorageUri.fsPath);
  const localDesktop = !vscode.env.remoteName && typeof vscode.env.uiKind === 'number' && vscode.env.uiKind === vscode.UIKind.Desktop;
  const localProjectHost = localDesktop || browser;
  const desktop = !browser && localDesktop;
  let desktopManager: ReturnType<typeof registerDesktopCredentialManager> | undefined;
  const botCredentials = createBotCredentialInteraction(context, undefined, () => currentData(), desktop
    ? (...args) => (desktopManager ??= registerDesktopCredentialManager(context))(...args) : undefined);
  const startSchedules = (scope: RuntimeScope) => new WorkflowScheduleRuntime(path.join(scope.data, 'schedules'), scope.data,
    directory => Promise.resolve(vscode.commands.executeCommand<boolean>('studio.internalSidebarProjectTrust', vscode.Uri.file(directory).toString(), false)).catch(() => false),
    async (target, workflowScheduleKey, signal) => {
      const combined = AbortSignal.any([signal, controller.signal, scope.lifetime.signal]);
      const runtime = await selectedRuntime();
      combined.throwIfAborted();
      const startup = new AbortController();
      const abort = () => startup.abort(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      try {
        await account.loadUserModels?.();
        combined.throwIfAborted();
        const session = await startProjectCli({ projectDir: target.directory, expectedProjectId: target.projectId, entryId: target.entryId,
          nodePath: runtime.nodePath, runtime, theme: 'dark', locale: vscode.env.language, surface: 'editor', userSettings: readUserSettings([]),
          dataDir: scope.data, authRoot, workflowScheduleKey, signal: AbortSignal.any([startup.signal, controller.signal, scope.lifetime.signal]) });
        try {
          const access = await attachAccess(session,{id:target.projectId,folderPath:target.directory,name:path.basename(target.directory)},true,false,scope.lifetime.signal);
          if (access && session.ready.systemAiConnectionProtocolVersion===2) {
            const sync = () => session.updateAuth(...access.auth(undefined,account.getAiConnection()));
            const subscription = account.onDidChange(sync);
            void session.closed.then(() => subscription.dispose());
            sync();
          }
          return session;
        } catch (error) { await session.close(); throw error; }
      } finally { signal.removeEventListener('abort', abort); }
    }, error => console.warn('Studio Workflow scheduler:', error instanceof Error ? error.message : 'unknown error'),
    async ({target,entrypointId,paramValues}, signal) => {
      const runtime = await selectedRuntime();
      const inspected = await inspectProjectCli(target.directory,runtime.nodePath,signal,undefined,undefined,vscode.env.language,false,runtime,authRoot);
      const project = inspected.projects.find(p=>p.id===target.projectId && p.entryId===target.entryId);
      if (!project || !account.authorizeBackgroundModels) return false;
      return account.authorizeBackgroundModels({ ...project, folderPath: target.directory }, signal, false, {entrypointId,paramValues}).catch(() => false);
    });
  let activeScope: RuntimeScope | undefined;
  const retireScope = () => {
    const scope = activeScope;
    activeScope = undefined;
    // Abort this window's leases only. Other desktop/Web clients may still own work in the account.
    if (scope) { scope.lifetime.abort(); scope.schedules?.dispose(); scope.usage.dispose(); }
    void hosts.close();
  };
  const scopeForAccount = (): RuntimeScope => {
    controller.signal.throwIfAborted();
    const workspace = account.workspace?.();
    if (activeScope && activeScope.workspace === workspace) return activeScope;
    retireScope();
    workspace?.prepare();
    const data = workspace?.runs ?? prepareLocalDirectory(localAccountDirectory());
    const scope: RuntimeScope = { workspace, data, lifetime: new AbortController(), usage: new ProjectUsageService(data,
      path.join(context.extensionUri.fsPath, 'dist', 'project-usage-worker.cjs'), account.platform
        ? uri => vscode.commands.executeCommand<ManagedUsageTarget | undefined>('studio.internalResolveFolderBotUsage', uri) : undefined) };
    if (browser || localDesktop) scope.processes = new ProjectProcessManager(data, path.join(context.extensionUri.fsPath, 'dist', 'workflow-process-service.cjs'));
    // Schedule execution stays desktop-only, with the same runtime history as an interactive run.
    if (desktop) try { scope.schedules = startSchedules(scope); }
    catch (error) { console.warn('Studio schedule storage:', error instanceof Error ? error.message : 'unknown error'); }
    return activeScope = scope;
  };
  const workspaceReady = account.waitForWorkspaceAccount?.();
  const warmScope = () => {
    if (controller.signal.aborted) return;
    try { scopeForAccount(); }
    catch (error) { console.warn('Studio account workspace:', error instanceof Error ? error.message : 'unknown error'); }
  };
  const warmLocalScope = desktop || browser && account.sharesWorkspace;
  if (warmLocalScope) { void Promise.resolve(workspaceReady).then(warmScope); }
  const accountScopeChanged = account.sharesWorkspace ? account.onDidChange(() => {
    if (activeScope && activeScope.workspace !== account.workspace?.()) retireScope();
    if (warmLocalScope) void Promise.resolve(workspaceReady).then(warmScope);
  }) : undefined;
  const captureScope = async () => { await workspaceReady; const scope = scopeForAccount(); scope.lifetime.signal.throwIfAborted(); return scope; };
  const configurationService = {
    store,
    systemModelCatalog: async (signal: AbortSignal) => {
      await account.loadUserModels?.();
      const catalog = await account.getSystemModelCatalog(AbortSignal.any([signal, controller.signal]));
      const preferred = account.getUserAgentModels()[0];
      return { ...catalog, ...(preferred?.source === 'system' ? { defaultModel: { credentialId: preferred.credentialId, model: preferred.model } } : {}) };
    },
    kanban: (input: { projectDir: string; projectId: string; entryId: string; call?: unknown }, signal: AbortSignal) =>
      readStudioKanbanDiagnostics(kanbanSessions, input, AbortSignal.any([signal, controller.signal])),
    configuration: async (input: Record<string,unknown>, signal: AbortSignal): Promise<unknown> => {
      assertAvailable();
      if(input.storage==='local') {
        if(input.open) { await vscode.commands.executeCommand('studio.openProjectConfigurations',input.projectDir,input.entryId); return {opened:true,storage:'local',projectDir:input.projectDir}; }
        const runtime = await selectedRuntime();
        return requestProjectCliConfiguration(String(input.projectDir), runtime.nodePath, input.call as Record<string, unknown>, signal, undefined, String(input.entryId), runtime, authRoot, account.workspace?.()?.owner ?? 'local');
      }
      // Remote Studio Control is explicit and never initiates interactive login on behalf of an agent.
      const connection = account.getConnection();
      if (!account.platform || !connection) throw new Error(t('Sign in to SteamHarness Server first.'));
      if(input.open) { await vscode.env.openExternal(vscode.Uri.parse(`${connection.serverUrl}/detail/${encodeURIComponent(String(input.projectId))}/entries/${encodeURIComponent(String(input.entryId))}/configurations`)); return {opened:true,storage:'server',projectId:input.projectId}; }
      return new ProjectServerClient(connection).configurations(String(input.projectId), String(input.entryId), String(input.target ?? 'draft'), signal, input.call as Record<string, unknown>);
    },
  };
  const runtimePackageDirectory = studioRuntimeArchives(context.extensionUri.fsPath);
  const runtimeNpmLatest = localProjectHost ? createRuntimeNpmLatest(controller.signal) : undefined;
  const templates = projectTemplatesRuntime(context.extensionUri.fsPath, vscode.env.language, runtimePackageDirectory);
  const runtimeModulesDirectory = process.env.STEAMHARNESS_STUDIO_PROJECT_MODULES;
  const installFromBundle = (directory: string, signal: AbortSignal) => installBundledProjectDependencies(
    directory, runtimePackageDirectory, runtimeModulesDirectory, signal);
  const currentData = () => account.workspace?.()?.runs ?? localAccountDirectory();
  const isBuiltinProjectDirectory = (directory: string): boolean => {
    const [id, builds, stamp, subdir, ...rest] = path.relative(path.join(currentData(), 'projects'), directory).split(path.sep);
    return PROJECT_UUID_PATTERN.test(id) && builds === 'builds' && /^[a-f0-9]{24}$/.test(stamp) && (!subdir || subdir === 'project') && !rest.length;
  };
  const applications = new Map<string, Promise<string>>();
  const dependencies = account.sharesWorkspace && localProjectHost ? new ProjectDependencies(
    () => account.workspaceRestoring ? undefined : account.workspace(), isBuiltinProjectDirectory, () => account.getState().serverUrl ?? '') : undefined;
  if (dependencies) account.setProjectDependencies(dependencies);
  const cached = (data: string, id: string, load: () => Promise<string>): Promise<string> => {
    const key = JSON.stringify([data, id]);
    const previous = applications.get(key);
    if (previous) return previous;
    const operation = load().catch(error => { applications.delete(key); throw error; });
    applications.set(key, operation); return operation;
  };
  const assistantDirectory = async (requestedData?: string): Promise<string> => {
    await workspaceReady;
    const data = requestedData ?? currentData();
    return cached(data, DEVELOPER_ASSISTANT_PROJECT_ID, () => realpath(context.extensionUri.fsPath).then(async extensionDirectory => {
      const studioRoot = path.resolve(extensionDirectory, '..', '..');
      let liveId: string | undefined;
      preparedAssistants.delete(data);
      const root = await prepareAssistantApplication({
        templateDir: path.join(extensionDirectory, 'dist', 'developer-assistant'),
        storageDir: data,
        dependencySources: assistantDependencySources(studioRoot),
        onVerifiedRelease: info => { liveId = liveDirectoryId(info); },
      });
      // Record the build actually checked against Studio's bundled application.
      // Matching a well-known ID or the shape of a cache path is insufficient.
      if (liveId) preparedAssistants.set(data, { root, liveId });
      return root;
    }));
  };
  const analysisDirectory = (data: string): Promise<string> => cached(data, ANALYSIS_PROJECT_ID, () => realpath(context.extensionUri.fsPath)
    .then(async extensionDirectory => prepareAnalysisApplication({
      templateDir: path.join(extensionDirectory, 'dist', 'analysis'),
      storageDir: data, dependencySources: [await assistantDirectory(data)],
    })));
  const listBuiltinProjectDirectories = async () => {
    const scope = await captureScope();
    const data = scope.data;
    const additional = account.platform ? await vscode.commands.executeCommand<{ directory: string; projectId: string; pending?: boolean }[]>(
      'studio.internalListAdditionalBuiltinProjects').then(rows => rows ?? [], () => undefined) : [];
    const applications = (additional ?? []).filter(row => path.isAbsolute(row.directory) && !row.pending).map(({ directory, projectId }) => {
      return cached(data, directory, async () => prepareBuiltinApplication({ templateDir: directory,
        storageDir: data, dependencySources: [await assistantDirectory(data)] }, projectId));
    });
    const results = await Promise.allSettled([assistantDirectory(data), analysisDirectory(data), ...applications]);
    scope.lifetime.signal.throwIfAborted();
    // All bundled projects share the assistant runtime. A single failed read
    // after an update must not turn into a confirmed empty library.
    const directories = results.flatMap(result => result.status === 'fulfilled' && isBuiltinProjectDirectory(result.value) ? [result.value] : []);
    return { directories, pending: additional?.some(row => row.pending), incomplete: !additional || directories.length !== results.length };
  };
  let analysisProjects: Project[] = [];
  const analysisReads = new WeakMap<RuntimeScope, Promise<unknown>>();
  const readAnalysis = (scope: RuntimeScope): Promise<unknown> => {
    scope.lifetime.signal.throwIfAborted();
    const existing = analysisReads.get(scope);
    if (existing) return existing;
    const pending = (async () => {
    const cli = await resolveProjectCli(await assistantDirectory());
    const reader = await import(pathToFileURL(path.join(path.dirname(cli.entry), 'web', 'local-analysis.mjs')).href);
    for (let attempt = 0; attempt < 3; attempt++) {
      assertAvailable();
      scope.lifetime.signal.throwIfAborted();
      const scopedProjects = () => studioAnalysisProjects(context, analysisProjects).filter(project => !isBuiltinProjectDirectory(project.folderPath));
      const projects = scopedProjects();
      const result = await reader.readLocalStudioAnalysis({ storageDir: scope.data,
        projects, locale: vscode.env.language });
      assertAvailable();
      scope.lifetime.signal.throwIfAborted();
      if (JSON.stringify(projects) === JSON.stringify(scopedProjects())) { return result; }
    }
    throw new Error('Studio project scope changed while reading analysis.');
    })().finally(() => { analysisReads.delete(scope); });
    analysisReads.set(scope, pending);
    return pending;
  };
  const credentialOwner = () => account.workspace?.()?.owner ?? null;
  const folderTrusted = (directory: string, interactive = false) => vscode.commands.executeCommand<boolean>(browser ? 'studio.internalIsWebBotFolderTrusted'
    : 'studio.internalSidebarProjectTrust', vscode.Uri.file(directory).toString(), interactive);
  const chatTarget = { assistantId: DEVELOPER_ASSISTANT_PROJECT_ID, isBuiltinProjectDirectory, localAssistantDirectory: assistantDirectory,
    resolveManaged: account.platform ? (uri: string) => vscode.commands.executeCommand<ManagedUsageTarget | undefined>('studio.internalResolveFolderBotUsage', uri) : undefined,
    trusted: folderTrusted };
  if (desktop || browser) context.subscriptions.push(registerBotManagementView(context, { captureScope,
    currentOwner: credentialOwner, target: chatTarget,
  }));
  const resolveCredentialTarget = createBotCredentialTargetResolver({ isBuiltinProjectDirectory, localAssistantDirectory: assistantDirectory,
    resolveManaged: account.platform ? uri => vscode.commands.executeCommand<ManagedUsageTarget | undefined>('studio.internalResolveFolderBotUsage', uri) : undefined,
    trusted: folderTrusted,
  });
  if (desktop) context.subscriptions.push(vscode.commands.registerCommand('studio.internalUseRemoteProjectCredential', async (input: unknown, raw: unknown, lifetime: AbortSignal) => {
    const credentialsUnavailable = { status: 'failed', reason: 'storage-unavailable' } as const;
    if (!(lifetime instanceof AbortSignal) || lifetime.aborted) return credentialsUnavailable;
    const owner = credentialOwner();
    const scope = await captureScope();
    let use;
    try { use = parseBotCredentialUse(raw); } catch { return { status: 'failed', reason: 'invalid-operation' }; }
    if (!['https.get-json', 'ssh.authenticate', 'ssh.list-directory'].includes(use.operation)) return { status: 'failed', reason: 'invalid-operation' };
    const target = await resolveCredentialTarget(input);
    if (!owner || !target || target === 'untrusted' || owner !== credentialOwner() || owner !== scope.workspace?.owner) return credentialsUnavailable;
    const signal = AbortSignal.any([controller.signal, scope.lifetime.signal, lifetime]);
    const { projectId, entryId, projectDirectory } = target.scope;
    if (signal.aborted) return credentialsUnavailable;
    return botCredentials({ id: projectId, folderPath: projectDirectory }, entryId, target.name,
      { action: 'use', use }, signal, undefined, async () => !signal.aborted && owner === credentialOwner() && await target.recheck());
  }));
  const webCredentials = browser ? registerWebBotCredentialManagement(context, credentialOwner) : undefined;
  const webCredentialTarget = async (project: Project, entryId: string) => {
    const uri = project.folderBot ? project.uri : vscode.Uri.file(project.folderPath).toString();
    const target = await resolveCredentialTarget({ uri, projectId: project.id, entryId });
    if (target === 'untrusted') throw new Error(t('Trust the current workspace first.'));
    if (!target) throw new Error('The Bot credential target is unavailable.');
    const workdir = !project.folderBot && project.assistant?.workdir;
    return workdir ? { ...target, scope: { ...target.scope, workdir }, recheck: async () => {
      try { await assertAssistantWorkspace(project.assistant!); }
      catch { return false; }
      return await folderTrusted(workdir) && await target.recheck();
    } } : target;
  };
  const openCredentials = !desktop && !browser ? undefined : async (input: unknown, owner: unknown, outlet?: string) => {
    if (outlet !== undefined && (typeof outlet !== 'string' || !/^[a-f\d-]{36}$/iu.test(outlet))) return;
    const accountScope = await captureScope();
    const signal = AbortSignal.any([controller.signal, accountScope.lifetime.signal]);
    if (owner !== credentialOwner() || owner !== (accountScope.workspace?.owner ?? null)) return;
    const target = await resolveCredentialTarget(input);
    if (target === 'untrusted') { if (outlet) return 'untrusted' as const; throw new Error(t('Trust the current workspace first.')); }
    if (!target || signal.aborted || owner !== credentialOwner()) return;
    if (webCredentials) {
      try { await webCredentials.open(target, accountScope.workspace?.owner ?? null, signal, outlet); }
      catch (error) { if (outlet) return 'storage' as const; throw error; }
      return;
    }
    const { projectId, entryId, projectDirectory, instanceId, workdir } = target.scope;
    const result = await botCredentials({ id: projectId, folderPath: projectDirectory,
      folderBot: instanceId && workdir ? { id: instanceId, directory: workdir } : undefined,
      assistant: !instanceId && workdir ? { workdir } : undefined,
    }, entryId, target.name, { action: 'manage' }, signal, undefined, async () => owner === credentialOwner() && await target.recheck(), undefined, outlet);
    if (outlet && result === 'unavailable') return 'storage' as const;
    if (result === 'busy') { if (outlet) return 'busy' as const; void vscode.window.showWarningMessage(t('A secure credential prompt is already open. Try again after closing it.')); }
  };
  const assertAvailable = (requiresWorkspaceTrust = true): void => {
    if (requiresWorkspaceTrust && !vscode.workspace.isTrusted) { throw new Error(t("Trust the current workspace first.")); }
    if (controller.signal.aborted) { throw new Error('Workflow host has stopped.'); }
  };
  // Only scopes issued by this host can use a workbench root outside the editor workspace.
  const workbenchScopes = new WeakMap<NonNullable<Project['assistant']>, () => Promise<void>>();
  const workbenchSessions = new Map<WebSession, () => Promise<void>>();
  const assertAssistantWorkspace = async (assistant: NonNullable<Project['assistant']>): Promise<void> => {
    const check = workbenchScopes.get(assistant);
    if (check) return check();
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file')
      .map(folder => ({ uri: folder.uri.toString(), folderPath: folder.uri.fsPath, name: folder.name }));
    if (!assistantWorkspaceAvailable(assistant, folders)) { throw new Error(t("steamharness assistant workspace is no longer available.")); }
  };
  const prepareRuntime = createImportRuntimePreparer();
  const prepareDownloadedProject: NonNullable<Launcher['prepareDownloadedProject']> = async (project, signal, log) => {
    assertAvailable();
    const runtime = await selectedRuntime();
    await prepareRuntime({ directory: project.directory, signal: AbortSignal.any([signal, controller.signal]), log, runtime,
      installedProject: { uri: vscode.Uri.file(project.directory).toString(), imported: [], verifiedDownload: project },
      env: createProjectCliEnvironment(process.env, undefined, runtime, authRoot) });
  };
  const archive = localProjectHost ? new ChatArchiveService(context, account, captureScope) : undefined;
  const launcher: Launcher = {
    available: true,
    botChats: localProjectHost ? createBotChatRuntime(path.join(context.extensionUri.fsPath, 'dist', 'project-usage-worker.cjs'), captureScope, chatTarget, 'bot', archive) : undefined,
    workflowWorkbench: localProjectHost ? createBotChatRuntime(path.join(context.extensionUri.fsPath, 'dist', 'project-usage-worker.cjs'), captureScope, chatTarget, 'workflow', archive) : undefined,
    kanbanWorkbench: localProjectHost ? createBotChatRuntime(path.join(context.extensionUri.fsPath, 'dist', 'project-usage-worker.cjs'), captureScope, chatTarget, 'kanban') : undefined,
    runtimeDependencies: !localProjectHost ? undefined : {
      bundleDirectory: runtimePackageDirectory && path.isAbsolute(runtimePackageDirectory) ? runtimePackageDirectory : undefined,
      inspect: (candidate, signal) => inspectRuntimeDependencies(candidate, runtimePackageDirectory, AbortSignal.any([signal, controller.signal]), runtimeNpmLatest),
      async replace(candidate, revision, signal, beforeReplace, log) {
        assertAvailable();
        if (!runtimePackageDirectory) throw new Error(t('This Studio build does not have a valid Core and CLI bundle.'));
        const combined = AbortSignal.any([signal, controller.signal]);
        const runtime = await selectedRuntime();
        return replaceRuntimeDependencies({ candidate, bundle: runtimePackageDirectory, revision, signal: combined,
          beforeReplace: directory => { assertAvailable(); return beforeReplace(directory); },
          install: (directory, manager) => installProjectDependencies({ directory, signal: combined, log, runtime, runtimeReplacement: manager }) });
      },
    },
    startLegacyLocalFrame: async (origin, options) => {
      const asset = (name: string) => readFile(path.join(context.extensionUri.fsPath, 'dist', name));
      if (options.kanban) {
        const scope = await captureScope();
        return startLegacyLocalFrame(origin, false, undefined, {
          kanban: { project: options.kanban, storage: scope.data, signal: scope.lifetime.signal },
          script: await asset('kanban-launch-ui.js'), style: await asset('kanban-launch-ui.css'),
        });
      }
      return startLegacyLocalFrame(origin, options.hideAccount, options.projectAppearance ? await asset('project-appearance-ui.js') : undefined,
        options.workflowWorkbench ? { workflow: true, script: await asset('workflow-workbench-ui.js'), style: await asset('workflow-workbench-ui.css') }
          : options.botChat ? { script: await asset('bot-chat-ui.js'), style: await asset('bot-chat-ui.css') } : undefined);
    },
    downloadDirectory: path.join(userHomeDirectory(), 'Downloads'),
    nodeRuntime: async () => {
      const runtime = await selectedRuntime();
      const base = nodeRuntimeEnvironment(runtime);
      const env = createProjectCliEnvironment(base, undefined, runtime, authRoot);
      return { nodePath: runtime.nodePath, env: { ...Object.fromEntries(Object.keys(base).filter(key => !(key in env)).map(key => [key, null])), ...env }, electron: runtime.electron };
    },
    analyzeProjectType: async sources => {
      const directory = await assistantDirectory();
      const { resolve } = await import('import-meta-resolve');
      const rules = await import(resolve('steamharness/executor/rules', pathToFileURL(path.join(directory, 'package.json')).href));
      const types = new Set<ProjectType>();
      for (const source of sources) {
        const type = rules.analyzeProjectScriptSource(source.text, source.name).executorProjectType;
        if (type === 'workflow' || type === 'bot') { types.add(type); }
      }
      return types.size === 1 ? [...types][0] : undefined;
    },
    templates: templates.templates,
    projectCreationDirectory: defaultProjectParentDirectory(),
    validateProjectCreation: templates.validate,
    createProject: async (input, signal = controller.signal) => {
      assertAvailable(false);
      const combined = AbortSignal.any([signal, controller.signal]);
      return templates.create(input, combined);
    },
    openProjectSchedules: !desktop ? undefined : async (project, openRun) => {
      const scope = await captureScope();
      const workflowSchedules = scope.schedules;
      if (!workflowSchedules) throw new Error(t('Could not open local schedule storage.'));
      if (project.projectType !== 'workflow' || project.assistant || project.folderBot || project.distribution === 'release' || !project.manifest?.version
        || isBuiltinProjectDirectory(project.folderPath)) throw new Error(t('Schedules are available for trusted local Workflow source projects.'));
      const target = { directory: await realpath(project.folderPath), projectId: project.id, entryId: project.entryId, version: project.manifest.version };
      await workflowSchedules.verifyTarget(target).catch(error => { throw new Error(error.message === 'authorization-changed' ? t('Trust this project folder before running it.') : t('The project entry has changed or is no longer available.')); });
      scope.lifetime.signal.throwIfAborted();
      openProjectSchedules(context, workflowSchedules, project, target, openRun, scope.lifetime.signal, async selection => {
        return !!await account.authorizeBackgroundModels?.(project, scope.lifetime.signal, true, selection);
      });
    },
    readLocalProjectId: async directory => (await readProjectDeclarationFromDirectory(directory)).projectId,
    installDependencies: async (directory, signal, log) => {
      const combined = AbortSignal.any([signal, controller.signal]);
      const runtime = await selectedRuntime();
      if (runtime.source === 'bundled' && await installFromBundle(directory, combined)) return;
      await installProjectDependencies({ directory, signal: combined, log, runtime });
    },
    prepareDownloadedProject,
    installDownloadedDependencies: async (directory, signal, log) => {
      assertAvailable();
      const root = vscode.workspace.workspaceFolders?.[0]?.uri;
      if (root?.fsPath !== directory) throw new Error(t('The project is no longer open.'));
      const runtime = await selectedRuntime();
      await prepareRuntime({ directory, signal: AbortSignal.any([signal, controller.signal]), log, runtime,
        installedProject: { uri: root.toString(), imported: readProjectHistory(context).imported },
        env: createProjectCliEnvironment(process.env, undefined, runtime, authRoot) });
    },
    hasProjectDependencies: hasImportedRuntime,
    prepareProjectTemplate: async (directory, signal) => { const runtime = await selectedRuntime(); return templates.prepare(directory, runtime.nodePath, AbortSignal.any([signal, controller.signal]), runtime); },
    prepareDistribution: async (project, snapshot, signal, progress) => {
      assertAvailable(); const runtime = await selectedRuntime();
      return prepareProjectDistributionCli(project.folderPath, runtime.nodePath, snapshot, AbortSignal.any([signal, controller.signal]), progress, runtime, snapshot ? project.entryId : undefined, authRoot);
    },
    readProjectDeclaration: readProjectDeclarationFromDirectory,
    reidentifyInstalledProject,
    packProject: async (directory, output, signal) => {
      assertAvailable();
      const runtime = await selectedRuntime();
      const { entry } = await resolveProjectCli(await assistantDirectory());
      const manifest = JSON.parse(await readFile(path.join(directory, 'steamharness.json'), 'utf8'));
      if (typeof manifest.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(manifest.id)) throw new Error('Invalid local project UUID.');
      await promisify(execFile)(runtime.nodePath, [entry, 'workspace', 'pack', manifest.id, '--layout', 'project', '--path', directory, '--output', output], {
        cwd: directory, windowsHide: true, timeout: 10 * 60_000, signal: AbortSignal.any([signal, controller.signal]),
        env: { ...createProjectCliEnvironment(process.env, undefined, runtime), STEAMHARNESS_WORKSPACE_PACKS_DIR: path.dirname(output) },
      });
    },
    updateAnalysisProjects: projects => { analysisProjects = [...projects]; },
    holdProjectReplacement: async (directory, signal, replacementScope) => {
      const scope = await captureScope();
      return await scope.processes?.hold(directory, AbortSignal.any([signal, scope.lifetime.signal, controller.signal]), replacementScope) ?? { dispose() {} };
    },
    inspectAnalysis: async () => {
      assertAvailable();
      const directory = await analysisDirectory((await captureScope()).data);
      const runtime = await selectedRuntime();
      const result = await inspectProjectCli(directory, runtime.nodePath, controller.signal, undefined, undefined, vscode.env.language, false, runtime, authRoot);
      const project = result.projects.find(project => project.id === ANALYSIS_PROJECT_ID && project.projectType === 'kanban');
      if (!project) { throw new Error(result.errors.join('\n') || 'Studio Analysis project is unavailable.'); }
      return { ...project, uri: vscode.Uri.file(directory).toString(), builtin: 'analysis' };
    },
    readSidebarEntries: vscode.env.remoteName && !browser ? undefined : readSidebarProjectEntries,
    readLibraryActivity: vscode.env.remoteName && !browser ? undefined : async projects => {
      const scope = await captureScope();
      const processes = scope.processes;
      const result = await readRunningLibraryProjects(scope.data, projects, Date.now(), processes
        ? () => processes.activityOrigins(scope.lifetime.signal) : undefined);
      return scope.lifetime.signal.aborted ? [] : result;
    },
    readProjectUsage: browser || desktop ? async input => (await captureScope()).usage.request(input) : undefined,
    readProjectRuntimeDependencies: browser || desktop ? async (address, projectId, managed) => {
      if (typeof address !== 'string' || address.length > 16_384 || !address.startsWith('file:')) return;
      try {
        const uri = vscode.Uri.parse(address, true);
        if (uri.authority || uri.query || uri.fragment || !path.isAbsolute(uri.fsPath)) return;
        const scope = await captureScope();
        const target = managed === true ? await vscode.commands.executeCommand<ManagedUsageTarget | undefined>('studio.internalResolveFolderBotUsage', address) : undefined;
        const directory = managed === true ? target?.projectDirectory : uri.fsPath;
        if (!directory || scope.lifetime.signal.aborted) return;
        const root = await realpath(directory);
        const declaration = await readProjectDeclarationFromDirectory(root);
        // Don't return details for a stale library item whose folder now belongs to another project.
        const expected = target?.projectId ?? projectId;
        if (typeof expected === 'string' && PROJECT_UUID_PATTERN.test(expected) && declaration.projectId !== expected.toLowerCase()) return;
        const { readProjectRuntimeDependencies } = await import('@steamharness/runtime-compatibility/node');
        return await readProjectRuntimeDependencies(root, AbortSignal.any([scope.lifetime.signal, AbortSignal.timeout(12_000)]),
          async () => (await studioProjectRuntime()).version);
      } catch { return undefined; }
    } : undefined,
    previewWeb: browser ? studioPreview : undefined,
    openHostedSidebar: async (...args) => {
      const preview = await (await import('./hosted-sidebar-preview')).openHostedSidebar(...args);
      if (!browser) return preview;
      try {
        const remote = await studioPreview(preview.url, 'hosted');
        if (args[2].aborted) { await remote.dispose(); args[2].throwIfAborted(); }
        return { ...preview, url: remote.url.href, close: async () => { await remote.dispose(); await preview.close(); } };
      } catch (error) { await preview.close(); throw error; }
    },
    inspect: async (paths, options) => {
      assertAvailable();
      const runtime = await selectedRuntime();
      const signal = options?.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
      signal.throwIfAborted();
      const results = await Promise.allSettled(paths.map(folder => inspectProjectCli(folder, runtime.nodePath, signal, undefined, undefined, vscode.env.language, options?.validationDetails, runtime, authRoot)));
      const projects = [], errors: string[] = [];
      for (let index = 0; index < results.length; index++) {
        const result = results[index];
        if (result.status === 'fulfilled') { projects.push(...result.value.projects); errors.push(...result.value.errors); }
        else { errors.push(`${paths[index]}: ${String(result.reason)}`); }
      }
      return { projects, errors };
    },
    localAssistantDirectory: assistantDirectory,
    listBuiltinProjectDirectories: localProjectHost ? listBuiltinProjectDirectories : undefined,
    isBuiltinProjectDirectory,
    openBotCredentials: openCredentials,
    openWebProjectCredentials: webCredentials ? async (project, signal) => {
      const accountScope = await captureScope();
      const lifetime = AbortSignal.any([controller.signal, accountScope.lifetime.signal, signal]);
      const owner = accountScope.workspace?.owner ?? null;
      const target = await webCredentialTarget(project, project.entryId);
      if (lifetime.aborted) return;
      await webCredentials.open(target, owner, lifetime);
    } : undefined,
    recheckWorkbenchAssistants() {
      for (const [lease, check] of workbenchSessions) void check().catch(() => lease.close());
    },
    inspectAssistant: async (target, folders, signal, origin) => {
      const lifetime = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
      lifetime.throwIfAborted();
      assertAvailable();
      const unavailable = () => new Error(t("steamharness assistant workspace is no longer available."));
      const workbench = origin === 'workbench';
      if (!workbench && !target || workbench && (!localProjectHost || folders.length !== (target ? 1 : 0) || folders[0]?.uri !== target?.uri)) throw unavailable();
      let check: ((interactive?: boolean) => Promise<void>) | undefined;
      if (workbench && target) {
        if (!path.isAbsolute(target.folderPath) || vscode.Uri.file(target.folderPath).toString() !== target.uri) throw unavailable();
        const canonical = await realpath(target.folderPath);
        check = async (interactive = false) => {
          assertAvailable();
          if (await realpath(canonical) !== canonical || !(await stat(canonical)).isDirectory()) throw unavailable();
          if (!await folderTrusted(canonical, interactive)) throw new Error(t('Trust this project folder before running it.'));
          assertAvailable();
        };
        lifetime.throwIfAborted();
        await check(true);
        target = { ...target, folderPath: canonical, uri: vscode.Uri.file(canonical).toString() };
      }
      const directory = await assistantDirectory();
      lifetime.throwIfAborted();
      if (!target) {
        // A tool opened beside the built-in Assistant has no installation folder to edit.
        target = { uri: vscode.Uri.file(directory).toString(), folderPath: directory, name: t('steamharness assistant') };
        check = async () => {
          assertAvailable();
          if (vscode.workspace.workspaceFolders?.length || directory !== await assistantDirectory()) throw unavailable();
        };
      }
      const primary = target;
      const roots = workbench ? [primary] : [primary, ...folders.filter(folder => folder.uri !== primary.uri)];
      const assistant = { standalone: true, workdir: primary.folderPath, roots,
        ...(workbench && folders.length && { workspaceBound: true as const }) };
      if (check) workbenchScopes.set(assistant, check);
      assertAvailable(); await assertAssistantWorkspace(assistant);
      lifetime.throwIfAborted();
      try {
        const runtime = await selectedRuntime();
        lifetime.throwIfAborted();
        const result = await inspectProjectCli(directory, runtime.nodePath, lifetime, directory, assistant, vscode.env.language, false, runtime, authRoot);
        lifetime.throwIfAborted();
        if (result.errors.length || !result.projects.some(project => project.id === DEVELOPER_ASSISTANT_PROJECT_ID && project.projectType === 'bot')) {
          applications.delete(JSON.stringify([currentData(), DEVELOPER_ASSISTANT_PROJECT_ID]));
        }
        return { ...result, projects: result.projects.map(project => {
          const prepared = createAssistantProject({ ...project, uri: '', assistant }, primary, roots);
          if (check) workbenchScopes.set(prepared.assistant!, check);
          return prepared;
        }) };
      } catch (error) {
        if (!lifetime.aborted) applications.delete(JSON.stringify([currentData(), DEVELOPER_ASSISTANT_PROJECT_ID]));
        throw error;
      }
    },
    start: async (project, surface, signal, options) => {
      const scope = await captureScope();
      const scopeSignal = AbortSignal.any([scope.lifetime.signal, controller.signal, ...(signal ? [signal] : [])]);
      const runtime = await selectedRuntime();
      const embeddedAccount = account.platform && options?.embedded === true && !project.entries.some(entry => entry.webApp);
      const localArtifacts = options?.embedded === true && desktop && !options.background && !project.folderBot?.background && project.entries.some(entry => entry.type === 'bot');
      const browserCredentialKey = webCredentials && options?.embedded === true && !options.background && !project.folderBot?.background && project.entries.some(entry => entry.type === 'bot')
        ? await Promise.resolve(vscode.commands.executeCommand<string | undefined>('studio.internalWebBotCredentialLeaseKey')).catch(() => undefined) : undefined;
      const webCredentialHost = webCredentials && browserCredentialKey && options?.embedded === true && !project.folderBot?.background
        && project.entries.some(entry => entry.type === 'bot');
      const backgroundCredentials = options?.backgroundBotCredentials;
      const backgroundCredentialHost = backgroundCredentials && !backgroundCredentials.signal.aborted && desktop && !options?.embedded && surface === 'editor'
        && !project.assistant && project.folderBot?.background !== false && await canAccessBotCredentialStorage(context) ? backgroundCredentials : undefined;
      const projectDirectory = await realpath(project.folderPath);
      const checkWorkbench = project.assistant && workbenchScopes.get(project.assistant);
      // A warm pooled host does not run the start callback again.
      if (project.assistant) await assertAssistantWorkspace(project.assistant);
      scopeSignal.throwIfAborted();
      // Keep unattended callers separate. Browser vault requests must also go
      // back to their originating workbench, not the first client of a shared CLI.
      const key = JSON.stringify([scope.data, scope.workspace?.owner, projectDirectory, project.id, project.distribution, surface, project.assistant ?? null,
        // A running aggregate owns a fixed set of routes. Keep its leases alive but open changed declarations on a fresh host.
        project.defaultEntry, project.entries.map(({ entryId, type, root, entry }) => [entryId, type, root, entry]),
        runtime.identity, account.platform, options?.embedded === true, options?.background === true, embeddedAccount, project.folderBot ?? null, localArtifacts,
        backgroundCredentialHost ? randomUUID() : null, ...(webCredentialHost ? ['web-credentials'] : [])]);
      const managedWorkspace = (assistant: Project['assistant']) => assistant?.standalone === true && !project.folderBot && project.distribution === 'release'
        && isBuiltinProjectDirectory(project.folderPath) && assistant.workdir === project.folderPath && assistant.roots.length === 1;
      const previewKey = webCredentialHost && /^[a-f\d]{64}$/.test(browserCredentialKey) ? createHmac('sha256', browserCredentialKey).update(key).digest('hex') : undefined;
      const lease = await hosts.acquire(
      key, project,
      async (port, hostSignal) => {
      assertAvailable();
      const roots = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file')
        .map(folder => ({ uri: folder.uri.toString(), folderPath: folder.uri.fsPath, name: folder.name }));
      // A launch from the library uses the release's own folder, never an unrelated open workspace.
      const ownFolder = !project.assistant && project.id === DEVELOPER_ASSISTANT_PROJECT_ID && project.distribution === 'release'
        && isBuiltinProjectDirectory(project.folderPath) && (roots.find(root => root.folderPath === project.folderPath)
          ?? (!roots.length && !project.folderBot && options?.embedded ? { uri: project.uri, folderPath: project.folderPath, name: project.name } : undefined));
      const workspaceAssistant = project.assistant ?? (ownFolder ? { standalone: true, workdir: ownFolder.folderPath, roots: [ownFolder] } : undefined);
      const managed = managedWorkspace(workspaceAssistant);
      const projectHome = managed ? prepareLocalDirectory(localProjectDirectory(scope.data, project.id)) : undefined;
      const assistant = workspaceAssistant && {
        ...workspaceAssistant,
        ...(roots.some(root => root.folderPath === workspaceAssistant.workdir) && { workspaceBound: true as const }),
        ...(projectHome && { workdir: projectHome, storageScope: 'managed-project' as const,
          roots: [{ uri: vscode.Uri.file(projectHome).toString(), folderPath: projectHome, name: project.name }] }),
      };
      if (project.assistant?.standalone) {
        if (project.folderPath !== await assistantDirectory()) { throw new Error('Invalid standalone assistant scope.'); }
        assertAvailable(); await assertAssistantWorkspace(project.assistant);
      }
      if (assistant && checkWorkbench) workbenchScopes.set(assistant, checkWorkbench);
      const theme = vscode.window.activeColorTheme.kind;
      const runSignal = AbortSignal.any([hostSignal, controller.signal, scope.lifetime.signal]);
      let bridge: StudioControlBridge | undefined;
      try {
        const manager = options?.embedded ? scope.processes : undefined;
        // Schedule workers must never inherit an interactive project's model lease.
        let studioControl: StudioControlConfiguration | undefined;
        // A project can declare the same ID and entry names as a built-in.
        // Establish ownership before handing out any bridge or model access.
        const builtin = !project.folderBot && isBuiltinProjectDirectory(project.folderPath);
        const trustedAssistant = builtin && project.id === DEVELOPER_ASSISTANT_PROJECT_ID &&
          projectDirectory === await realpath(await assistantDirectory(scope.data));
        const trustedAnalysis = builtin && project.id === ANALYSIS_PROJECT_ID &&
          projectDirectory === await realpath(await analysisDirectory(scope.data));
        const assistantAggregate = project.entries.some(entry => entry.entryId === STUDIO_CONTROL_ENTRY_ID && entry.type === 'workflow');
        const resources = trustedAssistant ? assistantResourceProjects(options?.resourceProjects) : undefined;
        if (trustedAssistant && (project.assistant || assistantAggregate)) {
          const directory = project.assistant ? await assistantDirectory() : project.folderPath;
          const assistantScope = (managed ? workspaceAssistant : assistant) ?? { workdir: directory, roots };
          const launchpad = managed && !!options?.embedded && !vscode.workspace.workspaceFolders?.length;
          if (!launchpad && !checkWorkbench && !studioControlWorkspaceAvailable(assistantScope, roots)) { throw new Error(t('Studio Control workspace is no longer available.')); }
          bridge = await startStudioControlBridge(createStudioControlHandler(assistantScope, runSignal, context, {
            ...configurationService, checkWorkbench, projectCreation: {
              parentDirectory: defaultProjectParentDirectory(), templates: templates.templates,
              create: async (input, signal) => {
                const created = await templates.create(input, signal);
                signal.throwIfAborted();
                resources!.created(created.directory);
                return created;
              },
            },
          }, projectHome && await realpath(projectHome), launchpad), runSignal);
          studioControl = { url: bridge.url, token: bridge.token, mcpServer: JSON.stringify({
            id: 'workflow-studio', command: [runtime.nodePath, (await resolveProjectCli(directory)).entry, 'mcp', directory, '--entry', STUDIO_CONTROL_ENTRY_ID],
            environment: { PATH: nodeRuntimeEnvironment(runtime).PATH!, ...createProjectCliEnvironment({}, undefined, runtime, authRoot), STEAMHARNESS_LOCAL_ACCOUNT_KEY: scope.workspace?.owner ?? 'local', ...(runtime.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
            inheritEnvironment: ['STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL', 'STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN'], timeout: 300_000,
          }) };
        } else if (trustedAnalysis && project.projectType === 'kanban') {
          bridge = await startStudioControlBridge(createStudioAnalysisHandler(() => readAnalysis(scope), runSignal), runSignal);
          studioControl = { url: bridge.url, token: bridge.token };
        }
        // Prewarming hosted Web apps in the launchpad does not use local model keys.
        if (project.entries.some(entry => !entry.webApp)) await account.loadUserModels?.();
        runSignal.throwIfAborted();
        const projectHost = dependencies && !assistant && !builtin && !project.folderBot && surface === 'editor'
          ? scope.projectHost ??= new ProjectExecutionHost(dependencies,launcher,async directory => vscode.workspace.isTrusted
            && !!await vscode.commands.executeCommand<boolean>('studio.internalSidebarProjectTrust',vscode.Uri.file(directory).toString(),false),
            scope.lifetime.signal,scope.processes?.dispatchMountedBoard.bind(scope.processes))
          : undefined;
        const session = await startProjectCli({ projectDir: projectDirectory, nodePath: runtime.nodePath, runtime, followRuntimeChanges: true,
          noticeProject: {
            project: project.folderBot ? project.name : project.aggregateName || project.name,
            entries: project.entries.map(({ entryId, name }) => ({ entryId, name: entryId === project.entryId ? project.name : name })),
            ...(project.folderBot && { instanceUri: project.uri }),
            ...(trustedAssistant && project.assistant && assistant?.workspaceBound && assistant.storageScope !== 'managed-project' && {
              assistant: {
                folder: pathToFileURL(assistant.workdir).href,
                workspace: vscode.workspace.workspaceFile?.scheme === 'file' ? vscode.workspace.workspaceFile.toString() : undefined,
              },
            }),
          },
          projectRoute:projectHost?.route({...project,folderPath:projectDirectory},runSignal),
          assistantProjectDir: assistant ? project.folderPath : undefined,
          folderBot: project.folderBot,
          localBotArtifactLabel: localArtifacts ? project.folderBot ? project.name : project.aggregateName || project.name : undefined,
          backgroundBotCredentials: backgroundCredentialHost,
          botCredentialPreviewKey: previewKey,
          botCredentials: localArtifacts || backgroundCredentialHost || previewKey ? async (entryId, label, action, signal) => {
            const active = AbortSignal.any([runSignal, signal]);
            const credentialProject = { ...project, assistant };
            if (previewKey && webCredentials) {
              const owner = scope.workspace?.owner ?? null;
              const target = await webCredentialTarget(credentialProject, entryId);
              if (action.action === 'manage') { await webCredentials.open(target, owner, active); return 'managed'; }
              return botCredentials(credentialProject, entryId, label, action, active, runSignal, undefined, webCredentials.vault(target, owner, runSignal));
            }
            // Approval reuse is keyed to the lease, not to a newly constructed request signal.
            return botCredentials(credentialProject, entryId, backgroundCredentialHost ? t('Background Bot: {0}', project.folderBot ? project.name : label) : label,
              action, active, backgroundCredentialHost?.signal ?? runSignal);
          } : undefined,
          expectedProjectId: project.id,
          webAppEntries: account.platform ? project.entries.filter(entry => !!entry.webApp) : undefined,
          entryId: project.entryId,
          resourceProjects: options?.resourceProjects,
          dataDir: scope.data,
          theme: theme === vscode.ColorThemeKind.Light || theme === vscode.ColorThemeKind.HighContrastLight ? 'light' : 'dark',
          surface: assistant ? 'assistant' : surface, platform: account.platform, authRoot, locale: vscode.env.language, assistant,
          studioControl, userSettings: readUserSettings([]), signal: runSignal, port, windowFocus,
          managed: manager && { manager, key: JSON.stringify([key, assistant, studioControl ? desktop : null, ...(previewKey ? [previewKey] : [])]), release: project.distribution === 'release', entries: project.entries,
            interactiveBoards:!!projectHost && !options?.background && project.entries.some(entry=>entry.type==='kanban' && !entry.webApp),
            sources: [projectDirectory, ...(options?.resourceProjects ?? []), ...assistant?.roots.map(root => root.folderPath) ?? [], ...(project.folderBot ? [project.folderBot.directory] : [])] } });
        if (runSignal.aborted || !vscode.workspace.isTrusted) {
          await session.close();
          runSignal.throwIfAborted();
          assertAvailable();
        }
        const entries = session.ready.project.entries;
        const background = !!project.folderBot?.background || options?.background === true;
        const trustedBuiltin = trustedAssistant || trustedAnalysis;
        let disconnectWebApp: (() => void) | undefined;
        const access = await attachAccess(session,project,background,trustedBuiltin,runSignal,() => disconnectWebApp?.()).catch(async error=>{await session.close();throw error;});
        const restrictedConfigurations = session.ready.restrictedConfigurationEntries?.some(entryId => entries.some(entry => entry.entryId === entryId));
        // Hosted Web Apps keep their provider-scoped session. An aggregate with
        // restricted configurations also needs the project account for role checks.
        const inheritEmbeddedAccount = embeddedAccount && !entries.some(entry => entry.webApp);
        const inheritProjectAccount = !!access && account.platform && (restrictedConfigurations || inheritEmbeddedAccount);
        const inheritSystemAi = inheritEmbeddedAccount && !project.folderBot?.background && session.ready.systemAiConnectionProtocolVersion === 2;
        let projectConnection: Connection | undefined, explicitAiConnection: Connection | undefined;
        let hostedEntry: string | undefined;
        let webAppRequest: { entryId: string; connection?: Connection; serverUrl?: string } | undefined;
        let checkingWebAppAccount = 0;
        let checkingWebAppConnection: Connection | undefined;
        const same = (left?: Connection, right?: Connection) => left?.serverUrl === right?.serverUrl && left?.accessToken === right?.accessToken;
        let generation = 0;
        const syncAuthentication = async (interactive = false) => {
          if (!access) return;
          const revision = ++generation;
          const currentAi = inheritSystemAi || explicitAiConnection ? account.getAiConnection() : undefined;
          if (!same(explicitAiConnection, currentAi)) explicitAiConnection = undefined;
          // Both grants use one verified identity, but the temporary capabilities remain separate.
          const sharedAi = inheritSystemAi && same(projectConnection, currentAi) ? projectConnection : undefined;
          const candidate = projectConnection;
          const granted = candidate && await access.allowed('account', !background && (interactive || !!restrictedConfigurations));
          if (revision !== generation || runSignal.aborted) return;
          session.updateAuth(...access.auth(granted ? candidate : undefined, explicitAiConnection ?? sharedAi));
        };
        const syncWebApp = async (connection?: Connection, interactive = false) => {
          const serverUrl = account.getState?.().serverUrl ?? connection?.serverUrl;
          if (runSignal.aborted || !hostedEntry) return;
          // Account verification republishes the same account even when the provider is offline.
          if (!interactive && webAppRequest?.entryId === hostedEntry && same(webAppRequest.connection, connection) && webAppRequest.serverUrl === serverUrl) return;
          const entryId = hostedEntry;
          webAppRequest = { entryId, connection, serverUrl };
          await session.connectWebApp?.(entryId, connection, { interactive, serverUrl });
        };
        const webAppFailed = () => {
          if (!runSignal.aborted) void vscode.window.showErrorMessage(t('Could not connect the Web application to your account. Check the Server configuration and retry.'));
        };
        disconnectWebApp = () => {
          if (!hostedEntry) return;
          webAppRequest = undefined;
          // This also aborts a provider exchange still in flight and disposes its old session.
          void syncWebApp(undefined).catch(webAppFailed);
        };
        const connectPlatform = async (purpose: 'project' | 'ai' | 'web-app', entryId: string, interactive = true, isCurrent = () => true) => {
          assertAvailable(); runSignal.throwIfAborted();
          if (!isCurrent()) return;
          if (background && purpose !== 'ai') return;
          if (!access && (purpose !== 'web-app' || interactive)) throw new Error(t('Update the project CLI to use Studio account or model access.'));
          if (purpose === 'ai') {
            if (session.ready.systemAiConnectionProtocolVersion !== 2) throw new Error(t('Update the project CLI to connect to System AI.'));
            const connection = interactive && !background ? await account.connectAi() : account.getAiConnection();
            runSignal.throwIfAborted();
            if (!connection || !isCurrent() || !same(connection, account.getConnection())) return;
            if (!await access!.allowed('system',interactive && !background)) throw new Error(t('Project access was denied.'));
            if (!runSignal.aborted && isCurrent() && same(connection, account.getAiConnection())) {
              explicitAiConnection = connection;
              await syncAuthentication();
            }
          } else {
            if (purpose === 'web-app' && !project.entries.some(entry => entry.entryId === entryId && entry.webApp)) return;
            // Keep the requested entry while signed out so a later login resumes it.
            if (purpose === 'web-app') {
              hostedEntry = entryId;
              if (!interactive) { await syncWebApp(account.getConnection()); return; }
            }
            let connection: Connection | undefined;
            if (purpose === 'web-app') { checkingWebAppAccount++; checkingWebAppConnection = account.getConnection(); }
            try { connection = await account.connect(); }
            finally { if (purpose === 'web-app' && !--checkingWebAppAccount) checkingWebAppConnection = undefined; }
            runSignal.throwIfAborted();
            if (!isCurrent()) return;
            if (!connection) { await vscode.commands.executeCommand('studio.openLogin'); return; }
            if (!same(connection, account.getConnection())) return;
            if (purpose === 'project') { projectConnection = connection; await syncAuthentication(true); }
            else if (hostedEntry === entryId && await access!.allowed('account',interactive && !background) &&
              isCurrent() && hostedEntry === entryId && same(connection,account.getConnection())) await syncWebApp(connection, true);
          }
        };
        if (account.platform) session.connectPlatform = connectPlatform;
        const accountChanged = account.onDidChange(state => {
          if (runSignal.aborted || state.status === 'checking') return;
          const current = account.getConnection();
          projectConnection = inheritProjectAccount || same(projectConnection, current) ? current : undefined;
          void syncAuthentication().catch(() => session.updateAuth());
          if (!checkingWebAppAccount || !same(checkingWebAppConnection, current)) void syncWebApp(current).catch(webAppFailed);
        });
        if (inheritProjectAccount) {
          projectConnection = account.getConnection();
          if (projectConnection) void syncAuthentication().catch(() => session.updateAuth());
          // Restore a saved session in this window without blocking local startup or opening sign-in.
          else if (inheritEmbeddedAccount) void account.connect().catch(() => undefined);
        }
        const webAppLogin = session.onWebAppLogin?.((entryId, isCurrent) => {
          if (account.platform && !runSignal.aborted) void connectPlatform('web-app', entryId, true, isCurrent).catch(webAppFailed);
        });
        const webAppErrors = session.onWebAppError?.((reason, isCurrent) => {
          const entryId = hostedEntry;
          if (!entryId || reason === 'login-cancelled' || runSignal.aborted) return;
          const retry = t('Retry');
          const messages = {
            'server-not-configured': t('The selected Server has not configured account integration for this Web application. Configure and restart the Server, then retry.'),
            'server-unsupported': t('The selected Server does not support account integration for this Web application. Update the Server, then retry.'),
            'account-unavailable': t('Your Server session is no longer valid. Sign in again from the Studio account menu, then retry.'),
            'server-unavailable': t('The account Server could not be reached. Check its address and connection, then retry.'),
            'service-unavailable': t('The Web application service could not be reached. Start the service and check its address in the Server configuration, then retry.'),
            'environment-unavailable': t('The Web application address in the selected project configuration could not be reached. Check that address and retry.'),
            'invalid-response': t('Account integration returned an invalid response. Check the Server and Web application service versions and configuration.'),
            'provider-unavailable': t('This Studio installation has no account provider for the Web application. Check the Studio extension configuration.'),
            'unknown': t('Could not connect the Web application to your account. Check the Server configuration and retry.'),
          };
          void vscode.window.showErrorMessage(messages[reason], retry).then(action => {
            if (action === retry && !runSignal.aborted) return connectPlatform('web-app', entryId, true, isCurrent);
          }).then(undefined, webAppFailed);
        });
        void session.closed.then(() => { accountChanged.dispose(); webAppErrors?.dispose(); webAppLogin?.dispose(); });
        const sessionBridge = bridge;
        void session.closed.then(() => sessionBridge?.close());
        if (resources) session.updateResourceProjects = resources.bind(session.updateResourceProjects);
        try { if (options?.resourceProjects) session.updateResourceProjects(options.resourceProjects); }
        catch (error) { await session.close(); throw error; }
        if (assistant || session.ready.project.entries.some(entry => entry.type === 'kanban')) {
          kanbanSessions.set(session, { directory: assistant?.workdir ?? project.folderPath,
            ...(assistant ? { resourceEntryId: project.entryId, roots: assistant.roots.map(root => root.folderPath) } : {}) });
          void session.closed.then(() => kanbanSessions.delete(session));
        }
        return session;
      } catch (error) { await bridge?.close(); throw error; }
    }, scopeSignal);
      if (checkWorkbench) {
        workbenchSessions.set(lease, checkWorkbench);
        void lease.closed.then(() => workbenchSessions.delete(lease));
        try { await checkWorkbench(); } catch (error) { await lease.close(); throw error; }
      }
      if (options?.watchForeground) {
        const storageScope = runNoticeScope(scope.data, project.id, project.entryId, project.folderBot ? { instanceId: project.folderBot.id }
          : project.assistant && !managedWorkspace(project.assistant) ? { workdir: project.assistant.workdir } : undefined);
        const id = runProjectNoticeId(project.id, pathToFileURL(projectDirectory).href, storageScope);
        const notices = new LocalNotifications(scope.data);
        const presence = randomUUID();
        let foreground = false;
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        const publish = () => {
          try { notices.setForeground(id, presence, foreground); }
          catch { /* Retry while focused, or let the lease expire on disconnect. */ }
        };
        const update = (active: boolean) => {
          if (foreground === active) return;
          foreground = active;
          publish();
          clearInterval(heartbeat);
          if (active) heartbeat = setInterval(publish, 5000).unref();
        };
        const watcher = options.watchForeground(update);
        const stop = () => {
          scopeSignal.removeEventListener('abort', stop);
          watcher.dispose();
          update(false);
        };
        if (scopeSignal.aborted) stop();
        else scopeSignal.addEventListener('abort', stop, { once: true });
        void lease.closed.then(stop);
      }
      if (windowFocus.focused()) lease.focus?.();
      // Opening or recovering a tab only checks its scope; sign-in needs a click.
      if (account.platform && project.entries.some(entry => entry.entryId === project.entryId && entry.webApp)) {
        void lease.connectPlatform?.('web-app', project.entryId, false).catch(() => {
          if (!scopeSignal.aborted) void vscode.window.showErrorMessage(t('Could not connect the Web application to your account. Check the Server configuration and retry.'));
        });
      }
      return lease;
    },
    cliEntry: async folder => { assertAvailable(); return (await resolveProjectCli(folder)).entry; },
    dispose: () => { controller.abort(); retireScope(); accountScopeChanged?.dispose(); userSettingsChanged.dispose(); userModelsChanged?.dispose(); windowFocusChanged?.dispose(); focusListeners.clear(); clearTimeout(settingsTimer); clearTimeout(runtimeRefresh); },
  };
  return launcher;
}
