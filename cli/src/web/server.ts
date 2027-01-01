import type { BotCredentialUseOperation } from 'steamharness';
import type { WebAppBinding } from "./web-app-preview";
import { assertProjectDataDirectory, localAccountDirectory, localEntryDirectory, localProjectDirectory, nativeBotId, prepareLocalDirectory } from "@steamharness/project-manifest/node";
import { assertConversationUi, botTurn, validateBotOperation } from '@steamharness/kanban-project';
import { createLocalRuntimePersistence, type RuntimePersistence } from "steamharness/runtime-storage";
import { WorkflowHistory } from "./workflow-history";
import { StudioHistoryAccess } from './studio-workflow-access';
import { studioPreviewMount } from './studio-preview-mount';
import { serveWebAsset } from './web-assets';
import { EntryWorkflows } from './entry-workflows';
import { createRunView, type OpenRunView } from './workflow-view';
import { hydrateUserSettings, userSettingsJsonReplacer } from './user-settings';
import {configurationCapability} from '@steamharness/project-configuration';
import { getUserSettings, parseUserSettings, type UserSettings } from 'steamharness';
import { ProjectConfigurations } from './project-configurations';
import { uploadConfigurationFile } from './configuration-files';
import { loadAgentModelCatalog } from './agent-model-catalog';
import { t } from './localization';
import { locale } from './localization';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { tmpdir } from 'node:os';
import { cp, mkdtemp, mkdir, readFile, rename, writeFile, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { assertLocalCliCoreCompatible, readInstalledProjectCoreVersion } from '../local';
import { readProjectRuntimeDependencies } from '@steamharness/runtime-compatibility/node';
import { readOnlineConnection } from '../online';
import type { PlatformConnections } from 'steamharness';
import { remoteWorkbenchTasks } from './remote-workbench';
import { ConversationController, sessionRunning } from './conversation-controller';
import { compactionCommand } from './workflow-types';
import { Controller } from './workflow-controller';
import { KanbanController } from './kanban-controller';
import { createProjectActions } from './workflow-actions';
import { migrateProjectHistory, type WorkspaceContract } from './workflow-workspace';
import { createWebRuntime, cliRoot, WEB_HOST_ENV, type WebConnection } from './runtime';
import { redactProjectData, projectWithUserSettings, modelContextWindowState, validateProjectValues, validateConversationCommandStates, mergeProjectParamStates, projectParameters, projectParamArgs, messageSettled, archivedConversation, type Runtime, type Project, type ConversationSession, type ConversationDraftUpdate, type Attachment, type ParamValues, type ParamState, type ConversationWorkspaceOption } from './workflow-types';
import { readLocalEntryResource } from './local-resource-reader';
import { parseKanbanBridgeCall } from '@steamharness/kanban-project';
import { previewAppearance, previewRun, previewBot, type EntryPreview } from './entry-preview';
import { EntryBoards, type BoardAssetReader } from './entry-boards';
import { historyText } from './project-isolation';
import { conversationResourceCards, inspectedCardDirectory, runResourceItems, type ResourceCardReference } from './resource-cards';
import type { AccountState } from './workflow-auth-client';
import { sharedWebLogin, signOutCliAccount } from './account-auth';
import type { WebHostConfiguration } from './host-config';
import { inspectWebProject, isLocalBuiltinAssistant } from './assistant-project';
import { ResourcePreviews } from './resource-preview';
import { createLocalActivityWriter, summarizeLocalRuns } from './local-analysis';
import { ConversationOwnership } from './conversation-ownership';
import { ConversationPages } from './conversation-pages';
import { ConversationHistory } from './conversation-history';
import { createGitWorktree, gitFolderStatuses, gitRepository, switchGitBranch } from './bot-git-repository';
import type { GitCommand } from './bot-git-types';
import { BotGitWorkspace } from './bot-git-workspace';
import { BotGitReviews } from './bot-git-review';
import { ConversationState, withoutModelRequest } from './conversation-state';
import { pathReferences } from './conversation-paths';
import { readConversationImage } from './conversation-images';
import { projectMentionFiles } from './mention-files';
import { importDroppedEntries, resolveDroppedPaths } from './dropped-paths';
import { defaultServerUrl } from '../service-url';
import { projectError } from '@steamharness/project-manifest';
import { localProjectCopyKey, readProjectDocument } from '@steamharness/project-manifest/node';
import { dependencyBotState, dependencyConversationVisible } from './project-isolation';
import { projectServerBrowserLink } from './project-server-link';
import { botMemoryDirectoryError, botMemoryDirectoryScope, createWebBotMemoryDirectories, runtimeDataDirectory } from './project-data-directory';
import { readFolderBotProfile } from './folder-bot-profile';
import { workflowScheduleHandler } from './workflow-schedule';
import { EntryConversations, botSummary, conversationProjection, type AggregateEntryCall } from './entry-conversations';
import { hostConversation } from './host-conversation';
import { respondToBotArtifacts } from './bot-artifacts';
import { credentialUnavailable, credentialUseSupported, type BotCredentialHost } from './bot-credential-host';

import { nativeViewAssets, conversationViewHtml, conversationViewClientId, scopeConversationViewMessage, passiveConversationViewMessage, type OpenConversationView } from './conversation-view';

type Message = Record<string, any>;
export interface WebOptions { entryId?: string; accountKey?: string; workdir?: string; mount?: { origin: string; basePath: string; catalog(): unknown; identityChanged?(): void;
  reloadProject?(): Promise<string | undefined>;
  preview?(target:Record<string,string>,input:Record<string,unknown>,actor:AggregateEntryCall['actor']): Promise<unknown>;
  openConversationView?: OpenConversationView;
  invokeEntry?(call: AggregateEntryCall): Promise<unknown>;
  openRunView?: OpenRunView;
  boards?: import('./board-views').BoardViews;
  entryChanged?(): void;
  observeEntries?(notify:(entryId:string) => void): () => void;
}; projectDir: string; port?: number; dataDir?: string; theme?: 'auto' | 'light' | 'dark'; runtime?: Runtime; runtimePersistence?: RuntimePersistence; runtimePersistenceForEntry?(entryId: string): RuntimePersistence; host?: WebHostConfiguration; initialPlatform?: PlatformConnections;
  remoteViewer?: { userId: string; serverUrl: string; credentialOperations?: readonly BotCredentialUseOperation[] };
  botCredentialHost?: BotCredentialHost;
  projectRoute?: import('@steamharness/project-manifest').ProjectRoute;
  /** Local terminal daemon: use native controllers without serving a browser. */
  cliBackground?: boolean;
  sharedCliHistory?: boolean;
  onStudioRunChange?(change: import('./local-analysis').StudioRunChange): void;
  onWebAppConfigurationChanged?(entryId: string, configuration: { id: string; name: string; params: Record<string, unknown> }): void;
  onWebAppLogin?(entryId: string, configuration: { id: string; name: string; params: Record<string, unknown> }): void;
}

export { startAggregateWebServer as startWebServer } from "./aggregate-server";

export async function startEntryWebServer(options: WebOptions, sharedCredentials?: { capability: string; cookie: string }) {
  const credentials = sharedCredentials ?? { capability: randomBytes(32).toString('hex'), cookie: `project_web_${randomBytes(8).toString('hex')}` };
  let host = options.host, port = options.port, closing = false;
  let restarting: Promise<void> | undefined;
  const open = () => startProjectWebServer({ ...options, host, port }, credentials, () => {
    if (options.mount?.identityChanged) { options.mount.identityChanged(); return; }
    if (closing || restarting) { return; }
    restarting = (async () => {
      await current.close();
      if (!closing) {
        current = await open();
        if (host?.resourceProjects) current.setHostResourceProjects(host.resourceProjects);
        if (host?.userSettings) await current.setHostUserSettings(host.userSettings);
      }
    })().finally(() => { restarting = undefined; });
    void restarting.catch(error => process.stderr.write(`Application identity restart: ${String(error)}\n`));
  });
  let current = await open();
  port = Number(new URL(current.origin).port);
  return {
    handle: (request: IncomingMessage, response: ServerResponse) => current.handle(request, response),
    get running() { return current.running; },
    get reloadBusy() { return current.reloadBusy; },
    get hasQueuedInput() { return current.hasQueuedInput; },
    get pendingMessages() { return current.pendingMessages; },
    hostDetached: () => current.hostDetached(),
    get origin() { return current.origin; }, get url() { return current.url; }, get project() { return current.project; },
    get configurations() { return current.configurations; }, get controller() { return current.controller; },
    readModelRequest: (sessionId: string, messageId: string, executionId: string) => restarting ? undefined : current.readModelRequest(sessionId, messageId, executionId),
    get projectController() { return current.projectController; }, get kanbanController() { return current.kanbanController; },
    openConversationView: (...args: Parameters<OpenConversationView>) => current.openConversationView(...args),
    invokeEntry: (call: AggregateEntryCall) => current.invokeEntry(call),
    openRunView: ((source, target) => current.openRunView(source, target)) satisfies OpenRunView,
    gitCommand: async (input: GitCommand) => { await restarting; return current.gitCommand(input); },
    hostTurn: async (input: Record<string, unknown>) => { await restarting; return current.hostTurn(input); },
    setHostUserSettings: async (value: UserSettings) => {
      const settings = parseUserSettings(value);
      host = { ...host, surface: host?.surface ?? 'editor', userSettings: settings };
      await restarting; await current.setHostUserSettings(settings);
    },
    setHostResourceProjects: (value: string[]) => {
      host = { ...host, surface: host?.surface ?? 'editor', resourceProjects: value };
      current.setHostResourceProjects(value);
    },
    setHostWebApps: async (value: Record<string, WebAppBinding>) => {
      host = { ...host, surface: host?.surface ?? 'editor', webApps: value };
      await restarting; await current.setHostWebApps(value);
    },
    setHostConnection: async (value: WebConnection | undefined, ai?: PlatformConnections['ai']) => {
      host = { ...host, surface: host?.surface ?? 'editor', connection: value, systemAiConnection: ai };
      await restarting; await current.setHostConnection(value, ai);
    },
    close: async () => { closing = true; try { await restarting; } finally { await current.close(); } },
  };
}

async function startProjectWebServer(options: WebOptions, credentials: { capability: string; cookie: string }, identityChanged: () => void) {
  const projectDir = await realpath(path.resolve(options.projectDir));
  let runtimeDependencies: ReturnType<typeof readProjectRuntimeDependencies> | undefined;
  const folderBot = options.host?.folderBot;
  const storageDir = options.dataDir ? path.resolve(options.dataDir) : prepareLocalDirectory(localAccountDirectory(options.accountKey));
  assertProjectDataDirectory(projectDir, storageDir);
  const clients = new Set<ServerResponse>();
  const entryObservers = new Set<() => void>();
  let conversationRevision = 0;
  let connection: WebConnection | undefined;
  let aiConnection: PlatformConnections['ai'];
  const runtimeConnection = () => ({ ...connection, aiServerUrl: aiConnection?.serverUrl, aiAccessToken: aiConnection?.accessToken });
  let account: AccountState = options.remoteViewer ? {
    status: 'authenticated', serverUrl: options.remoteViewer.serverUrl, revision: 0,
    user: { userId: options.remoteViewer.userId, email: null, displayName: '' },
  } : { status: 'signed-out', serverUrl: defaultServerUrl(), revision: 0 };
  let signedOut = false;
  let authIdentity: string | undefined = '';
  const browserLogin = sharedWebLogin(credentials ?? options);
  const unsubscribeLogin = browserLogin.subscribe(error => {
    if (hostManaged || !projectOnline) return;
    if (browserLogin.busy) { account = { ...account, status: 'checking', error: undefined }; broadcast(); }
    else { void refreshAuth(true).then(() => { if (error && !hostManaged && !signedOut) { account = { ...account, status: 'error', error }; broadcast(); } }); }
  });
  let hostConnection = options.host?.connection;
  let hostAiConnection = options.host?.systemAiConnection ?? (hostConnection?.aiServerUrl && hostConnection.aiAccessToken ? { serverUrl: hostConnection.aiServerUrl, accessToken: hostConnection.aiAccessToken } : undefined);
  let webApps = options.host?.webApps ?? {};
  let userSettings = options.host?.userSettings ? parseUserSettings(options.host.userSettings) : getUserSettings();
  let hostManaged = options.host !== undefined;
  const projectOnline = Boolean(options.initialPlatform?.project);
  const platformUi = options.host?.platform === true || projectOnline || !!options.remoteViewer;
  let authEpoch = 0;
  let authenticationInitialized = false;
  let authCheck: AbortController | undefined;
  const sensitiveTokens = new Set<string>();
  const previewCredentialKey = options.host?.botCredentialPreviewKey && Buffer.from(options.host.botCredentialPreviewKey);
  if (options.host?.botCredentialPreviewKey) sensitiveTokens.add(options.host.botCredentialPreviewKey);
  const rememberModelKeys = (settings: UserSettings) => { for (const model of settings.agent.models ?? []) if (model.source === "third-party") sensitiveTokens.add(model.apiKey); };
  rememberModelKeys(userSettings);
  let resourceProjects = options.host?.resourceProjects ?? [];
  const hostKind = options.host && process.env[WEB_HOST_ENV] === 'studio' ? 'studio' : 'cli-web';
  // The stdio capability is issued only by the local desktop Bot host.
  const localBotManagement = hostKind === 'studio' && options.host?.localBotArtifacts === true && !folderBot?.background;
  let sharedRuntimePersistence: RuntimePersistence | undefined;
  let sharedRuntimeDirectory = '';
  const executor = options.runtime ?? createWebRuntime(projectDir, storageDir, runtimeConnection, { entryId: options.entryId, accountKey: options.accountKey, workdir: options.workdir, hostKind, folderBot, actor: () => ({ userId: account.user?.userId, isSystemAdmin: false }), userSettings: () => userSettings, persistence: dir => dir === sharedRuntimeDirectory ? sharedRuntimePersistence : undefined, observeEntries:options.mount?.observeEntries, entryRuntime: call => {
    if (!options.mount?.invokeEntry) throw new Error('Entry control requires an aggregate host.');
    if (call.sourceEntryId !== project.entryId || options.remoteViewer || folderBot?.background || isHostConversation(call.sourceConversationId ?? '')) {
      throw Object.assign(new Error('A local Bot or Workflow execution is required.'),{code:'ENTRY_RUNTIME_UNAVAILABLE'});
    }
    return options.mount.invokeEntry(call);
  } });
  const runtimeOverrides: Pick<Runtime, 'run' | 'resolveParams' | 'cancel' | 'dispose' | 'kanbanBridge' | 'openConversationView'> = {
    openConversationView: (source, target, emit) => {
      if (!options.mount?.openConversationView || source.projectId !== project.id || source.entryId !== project.entryId) throw Object.assign(new Error('A local aggregate host is required.'), { code: 'ENTRY_RUNTIME_UNAVAILABLE' });
      return options.mount.openConversationView({ ...source, userId: account.user?.userId }, target, emit);
    },
    kanbanBridge: async (source, call, abortSignal, viaBoard) => {
      if (call.operation === 'entries.list') return (options.mount?.catalog() as { entries?: unknown[] } | undefined)?.entries ?? [];
      if (call.operation==='entries.preview') {
        const {kind,entryId,alias,bindingId,runId,sessionId,requestId,phase}=call.input;
        if (!options.mount?.preview || !options.mount.invokeEntry || !kanbanController || !source.kanban || source.kanban.webApp
          || source.id!==project.id || source.entryId!==project.entryId || options.remoteViewer || options.host?.assistant
          || !alias && entryId===source.entryId) throw projectError('PROJECT_CAPABILITY_DENIED');
        const actor={userId:account.user?.userId,isSystemAdmin:false};
        const epoch=authRevision, current=kanbanController.preview;
        let binding=bindingId;
        const read=async (input:Message)=>{
          if(closing || epoch!==authRevision || current!==kanbanController?.preview) throw projectError('PROJECT_BINDING_CHANGED');
          if (!alias) return options.mount!.preview!({entryId:String(entryId),source:'local'},{...input,kind},actor);
          const result=await options.mount!.invokeEntry!({entryId:String(entryId),projectId:project.id,sourceEntryId:source.entryId,
            actor,action:'project',input:{kind,entryId,alias,bindingId:binding,input:{[kind==='bot'?'type':'action']:'mount',entryId,...input}}}) as import('@steamharness/project-manifest').ProjectResult;
          if(!result.bindingId || binding && binding!==result.bindingId) throw projectError('PROJECT_BINDING_CHANGED');
          binding=result.bindingId;
          return result.value;
        };
        const mode=phase==='check' ? 'check' : 'preview';
        const preview=await read({mode,runId,sessionId,requestId}) as EntryPreview;
        abortSignal?.throwIfAborted();
        if(!preview || epoch!==authRevision || current!==kanbanController.preview) throw projectError('PROJECT_BINDING_CHANGED');
        if(phase==='check') return {bindingId:binding};
        if(phase==='read') return {bindingId:binding,preview};
        if(preview.board) {
          const {nonce,path}=preview.board;
          if(alias) entryBoards.bind(nonce,async(path,frame)=>await read({mode:'asset',path,frame}) as Awaited<ReturnType<BoardAssetReader>>);
          return {bindingId:binding,nonce,url:'/entries/'+(alias ? project.entryId : entryId)+path};
        }
        const nonce=entryBoards.ticket(current.nonce);
        return {bindingId:binding,nonce,preview,url:'/entries/'+project.entryId+'/kanban/'+current.nonce+'/.preview/'+nonce};
      }
      if (call.operation === 'entries.project' && options.mount?.invokeEntry && source.id === project.id && source.entryId === project.entryId
        && source.projectType === 'kanban' && !source.kanban?.webApp && !options.remoteViewer && !options.host?.assistant) {
        const operation=call.input.input as Message;
        if (operation.type==='mount' || operation.action==='mount') throw projectError('PROJECT_CAPABILITY_DENIED');
        return options.mount.invokeEntry({ entryId:String(call.input.entryId),projectId:source.id,sourceEntryId:source.entryId,
          action:'project',input:call.input,actor:{userId:account.user?.userId,isSystemAdmin:false},abortSignal });
      }
      if (call.operation === 'entries.workflow' || call.operation === 'conversations.list') {
        if (!options.mount?.invokeEntry || source.id !== project.id || source.folderPath !== project.folderPath) throw Object.assign(new Error('A local aggregate execution host is required.'), { code: 'ENTRY_RUNTIME_UNAVAILABLE' });
        return options.mount.invokeEntry({ entryId: String(call.input.entryId), viaBoard,
          projectId: source.id, actor: { userId: account.user?.userId, isSystemAdmin: false }, abortSignal,
          action: call.operation === 'entries.workflow' ? 'workflow-control' : 'kanban-bot-list', input: call.input, sourceEntryId: source.entryId });
      }
      throw Object.assign(new Error('The requested Kanban file is unavailable.'), { code: 'KANBAN_FILE_UNAVAILABLE' });
    },
    run: (request, emit, onModelRequest) => {
      const settings = hydrateUserSettings(request.userSettings, userSettings);
      const external = options.cliBackground || !!request.entryCall?.projectId || request.entryChain?.some(entry=>entry.includes(':'));
      const hosted = isHostConversation(request.conversationId);
      const credentialsAllowed = hosted ? backgroundCredentialMode && backgroundCredentialTurns.has(request.conversationId) : credentialInput;
      const allowBotCredentialInput = credentialsAllowed && request.allowBotCredentialInput && !request.readOnly && !request.entryCall ? true as const : undefined;
      const allowUse = hosted ? backgroundCredentialMode === 'capture-and-use' : credentialUse;
      const input = { ...request, allowBotArtifactPublish: artifactStore && request.allowBotArtifactPublish && !hosted && !external ? true as const : undefined,
        ...(external && {toolPermissionPolicies:Object.fromEntries((projectParameters(request.project,request.entrypointId).tools ?? []).map(tool=>[tool.name,{
          enabled:tool.enabled !== false && request.toolPermissionPolicies?.[tool.name]?.enabled !== false,autoApprove:false,
        }]))}),
        allowEntryCalls: options.mount?.invokeEntry && !options.remoteViewer && !folderBot?.background && !hosted && !request.readOnly
          && (!request.entryCall || request.entryChain?.length) && ['bot','workflow'].includes(request.project.projectType) ? true as const : undefined,
        allowBotSettings: settingsAvailable && !hosted && !request.entryCall && (request.allowBotArtifactPublish || allowBotCredentialInput) ? true as const : undefined,
        allowBotCredentialInput, allowBotCredentialStructured: allowBotCredentialInput && options.host?.localBotCredentialStructured,
        allowBotCredentialUse: allowBotCredentialInput && allowUse ? true as const : undefined,
        botCredentialUseOperations: allowBotCredentialInput && allowUse ? options.remoteViewer?.credentialOperations ?? options.host?.botCredentialUseOperations : undefined,
        botCredentialScopedOperations: allowBotCredentialInput && allowUse ? options.host?.botCredentialScopedOperations : undefined,
        userSettings: external ? {agent:{...settings.agent,permissionPolicy:settings.agent.permissionPolicy === 'read-only' || userSettings.agent.permissionPolicy === 'read-only' ? 'read-only' as const : 'workspace' as const}}
          : folderBot?.background ? { agent: { ...settings.agent, permissionPolicy: userSettings.agent.permissionPolicy } } : settings };
      return options.host?.surface === 'editor' && onModelRequest ? executor.run(input, emit, onModelRequest) : executor.run(input, emit);
    },
    resolveParams: (...args) => executor.resolveParams(...args),
    cancel: runId => executor.cancel(runId),
    dispose: () => executor.dispose(),
  };
  const runtime: Runtime = Object.assign(Object.create(executor), runtimeOverrides);
  let inspected;
  try { inspected = await inspectWebProject(runtime, projectDir, options.host); } catch (error) { unsubscribeLogin(); runtime.dispose(); throw error; }
  const descriptor = (inspected.projects.find(entry => entry.entryId === options.entryId) ?? inspected.projects[0]) as Project & { runtime?: { harnessVersion: string; harnessPath: string; botSettingsChildVersion?: number; botMemoryManagementVersion?: number; botMemoryDirectoryVersion?: number; folderBotProfileVersion?: number; botCredentialInputVersion?: number; botCredentialUseVersion?: number } };
  try {
    if (!descriptor) throw new Error(inspected.errors.join('\n') || 'No Workflow project found.');
    if (folderBot?.profileRecord && descriptor.runtime?.folderBotProfileVersion !== 1) throw new Error('Update the project SDK to use this folder Bot profile.');
    if (!options.runtime) await assertLocalCliCoreCompatible(projectDir, descriptor.runtime!.harnessVersion);
    if (!['bot', 'workflow', 'kanban'].includes(descriptor.projectType)) throw new Error('Unsupported Workflow project type.');
  } catch (error) { unsubscribeLogin(); runtime.dispose(); throw error; }
  const project: Project = projectWithUserSettings(descriptor, userSettings);
  const historyCopy = options.remoteViewer || folderBot || options.host?.assistant ? undefined : await readProjectDocument(projectDir)
    .then(document=>localProjectCopyKey(projectDir,project.id,document.storeInstall as {origin:string;entryId:string}|undefined)).catch(()=>undefined);
  const localWorkingFolders = project.projectType === 'bot' && !options.host && !options.remoteViewer;
  const canChooseWorkdir = project.conversation?.folderSelection?.enabled === true && project.assistant?.workspaceBound !== true;
  const instanceWorkdir = folderBot?.background === false ? folderBot.directory : undefined;
  const conversationWorkspaceOptions = (): ConversationWorkspaceOption[] => {
    const paths = [...new Set([folderBot?.directory ?? project.folderPath, ...resourceProjects])].filter(value => typeof value === 'string' && path.isAbsolute(value));
    return paths.map(value => ({ id: value, name: path.basename(value) || value, path: value }));
  };
  let rememberedWorkdir: string | null | undefined;
  let resolvedRememberedWorkdir: string | undefined;
  let rememberedWorkdirEpoch = 0;
  // Only supply the host folder implicitly while it is the active default.
  const initialInstanceWorkdir = () => resolvedRememberedWorkdir === instanceWorkdir ? instanceWorkdir : undefined;
  // Keep the declared capability on the controller so saved conversations retain their folders.
  const publicProject = () => project.conversation?.folderSelection?.enabled
    ? { ...project, conversation: { ...project.conversation, folderSelection: canChooseWorkdir
      ? { enabled: true as const, options: conversationWorkspaceOptions(), lastWorkdir: resolvedRememberedWorkdir ?? null } : undefined } }
    : project;
  const importedWorkspaceRoot = path.join(localProjectDirectory(storageDir, project.id), 'workspace-folders');
  const isManagedWorkspaceFolder = async (candidate: string): Promise<boolean> => {
    const managedRoot = await realpath(importedWorkspaceRoot).catch(() => undefined);
    if (!managedRoot) return false;
    const relative = path.relative(managedRoot, candidate);
    return relative === '' || (!path.isAbsolute(relative) && !relative.startsWith('..' + path.sep));
  };
  const matchWorkspaceOption = async (value: string, candidate: string): Promise<string | undefined> => {
    const options = conversationWorkspaceOptions();
    const exact = options.find(option => option.id === value || option.path === value || option.id === candidate || option.path === candidate);
    if (exact) return exact.id;
    for (const option of options) {
      if (await realpath(option.path).catch(() => undefined) === candidate) return option.id;
    }
    return undefined;
  };
  const resolveConversationWorkdir = async (value: unknown = initialInstanceWorkdir()): Promise<string | undefined> => {
    if (!canChooseWorkdir || value === undefined) return;
    if (typeof value !== 'string' || !path.isAbsolute(value) || value.length > 4096) throw new Error(t('Choose a valid folder.'));
    const candidate = await realpath(value);
    if (!(await stat(candidate)).isDirectory()) throw new Error(t('Choose a folder.'));
    if (await matchWorkspaceOption(value, candidate)) return candidate;
    await mkdir(importedWorkspaceRoot, { recursive: true, mode: 0o700 });
    if (await isManagedWorkspaceFolder(candidate)) return candidate;
    const destination = path.join(importedWorkspaceRoot, `${globalThis.crypto.randomUUID()}-${path.basename(candidate) || 'folder'}`);
    await cp(candidate, destination, { recursive: true, verbatimSymlinks: true, errorOnExist: true });
    return await realpath(destination);
  };
  const resolveRegisteredConversationWorkdir = async (value: unknown = initialInstanceWorkdir()): Promise<string | undefined> => {
    if (!canChooseWorkdir || typeof value !== 'string' || !path.isAbsolute(value) || value.length > 4096) return;
    const candidate = await realpath(value).catch(() => undefined);
    if (!candidate || !(await stat(candidate).catch(() => undefined))?.isDirectory()) return;
    if (await matchWorkspaceOption(value, candidate)) return candidate;
    if (await isManagedWorkspaceFolder(candidate)) return candidate;
    return;
  };
  const resolveAllowedRememberedWorkdir = async (value: unknown): Promise<string | undefined> => {
    if (typeof value !== 'string' || !path.isAbsolute(value) || value.length > 4096) return;
    const candidate = await realpath(value).catch(() => undefined);
    if (!candidate || !(await stat(candidate).catch(() => undefined))?.isDirectory()) return;
    const matched = await matchWorkspaceOption(value, candidate);
    if (matched) return matched;
    if (await isManagedWorkspaceFolder(candidate)) return candidate;
    return;
  };
  const computeRememberedWorkdir = async (value: string | null | undefined): Promise<string | undefined> => {
    if (!canChooseWorkdir || value === null) return undefined;
    if (typeof value === 'string') return resolveAllowedRememberedWorkdir(value);
    // Prefer the folder opened by the host over a guess from older conversations.
    if (instanceWorkdir) return instanceWorkdir;
    const sessions = [...(conversationController?.sessions ?? [])]
      .filter(session => !session.origin && typeof session.workdir === 'string' && session.workdir)
      .sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0));
    for (const session of sessions) {
      const resolved = await resolveAllowedRememberedWorkdir(session.workdir);
      if (resolved) return resolved;
    }
    return undefined;
  };
  const syncRememberedWorkdir = async (notify = false): Promise<boolean> => {
    const epoch = ++rememberedWorkdirEpoch;
    const resolved = await computeRememberedWorkdir(rememberedWorkdir);
    if (epoch !== rememberedWorkdirEpoch) return false;
    const changed = resolved !== resolvedRememberedWorkdir;
    resolvedRememberedWorkdir = resolved;
    if (changed && notify) broadcast();
    return changed;
  };
  const updateRememberedWorkdir = async (next: string | null): Promise<void> => {
    const epoch = ++rememberedWorkdirEpoch;
    rememberedWorkdir = next;
    const resolved = await computeRememberedWorkdir(next);
    if (epoch !== rememberedWorkdirEpoch) return;
    resolvedRememberedWorkdir = resolved;
    if (storageReady && conversationHistory) {
      pendingSave = conversationHistory.saveLastWorkdir(next);
      await pendingSave;
    }
    broadcast();
  };
  const remoteCredentialHost = options.remoteViewer?.credentialOperations?.length && project.projectType === 'bot' ? options.botCredentialHost : undefined;
  const credentialHost = remoteCredentialHost ?? (hostKind === 'studio' && options.host?.localBotCredentials === true && !options.host?.backgroundBotCredentials && !folderBot?.background && !projectOnline && project.projectType === 'bot'
    ? options.botCredentialHost : undefined);
  const credentialInput = !!credentialHost && project.conversation?.engine === 'agent' && descriptor.runtime?.botCredentialInputVersion === 1;
  const credentialUse = credentialInput && credentialUseSupported && (remoteCredentialHost || options.host?.localBotCredentialUse === true) && descriptor.runtime?.botCredentialUseVersion === 1 ? true as const : undefined;
  const backgroundCredentialHost = remoteCredentialHost ?? (hostKind === 'studio' && options.host?.backgroundBotCredentials === true && !projectOnline && project.projectType === 'bot' && folderBot?.background !== false
    ? options.botCredentialHost : undefined);
  const backgroundCredentialMode: 'capture' | 'capture-and-use' | undefined = backgroundCredentialHost && project.conversation?.engine === 'agent' && descriptor.runtime?.botCredentialInputVersion === 1
    ? credentialUseSupported && (remoteCredentialHost || options.host?.localBotCredentialUse === true) && descriptor.runtime?.botCredentialUseVersion === 1 ? 'capture-and-use' : 'capture' : undefined;
  // A saved receipt cannot authorize a new device lease or a Web client.
  const backgroundCredentialTurns = new Map<string, string>();
  const credentialConversationHost = credentialUse && (remoteCredentialHost || options.host?.localBotCredentialConversationApproval === true) ? credentialHost : undefined;
  const credentialAutomaticHost = credentialUse && options.host?.localBotCredentialPermissionPolicy === true ? credentialHost : undefined;
  const toolVisible = (tool: { name: string }) => (credentialInput || tool.name !== 'bot_credentials_request') && (credentialUse || tool.name !== 'bot_credentials_use');
  project.tools = project.tools?.filter(toolVisible);
  const credentialLifetime = new AbortController();
  const applyUserSettings = () => {
    const view = projectWithUserSettings({ ...descriptor, agentModelPolicy: project.agentModelPolicy }, userSettings);
    project.fields = view.fields;
    project.entrypoints = view.entrypoints?.map(entry => ({ ...entry, tools: entry.tools?.filter(toolVisible) }));
  };
  const entryBoards = new EntryBoards();
  const previewDocument=async()=>{
    const {css,js}=await nativeViewAssets(path.join(cliRoot(),'dist/web'),'entry-view');
    return '<!doctype html><html lang="'+(locale()==='zh-CN'?'zh-CN':'en')+'"><meta charset="utf-8"><style>'+css+
      'body{overflow:auto}.entry-preview{margin:0}</style><body><script nonce="__STEAMHARNESS_KANBAN_NONCE__">'+js+'</script></body></html>';
  };
  const resources = new ResourcePreviews(project, runtime, storageDir, () => connection, () => resourceProjects, () => broadcast(), options.mount?.basePath);
  const activityDirectory = runtimeDataDirectory(storageDir, project, folderBot?.id);
  assertProjectDataDirectory(projectDir, activityDirectory);
  if (!options.dataDir) prepareLocalDirectory(activityDirectory);
  const key = path.relative(storageDir, activityDirectory);
  const saved: { sessions?: ConversationSession[]; activeId?: string; selectionVersion?: number } = {};
  let pendingSave = Promise.resolve();
  const runtimeDirectory = path.join(activityDirectory, 'runtime');
  const botScope = { projectId: project.id, entryId: project.entryId };
  const runtimePersistence = options.runtimePersistence ?? createLocalRuntimePersistence({ directory: runtimeDirectory, botScope });
  sharedRuntimeDirectory = runtimeDirectory;
  sharedRuntimePersistence = runtimePersistence;
  const localBot = localBotManagement && project.projectType === 'bot';
  const artifactStore = localBot && descriptor.tools?.some(tool => tool.name === 'bot_files_publish') ? runtimePersistence.botArtifacts?.(botScope) : undefined;
  const settingsHost = hostKind === 'studio' && !projectOnline && !folderBot?.background && project.conversation?.engine === 'agent' && (localBot || !!credentialHost);
  const settingsAvailable = settingsHost && !!runtimePersistence.botSettings && descriptor.tools?.some(tool => tool.name === 'bot_vars');
  let artifactRemovalRevision: number | undefined;
  const memoryStore = localBot && project.conversation?.engine === 'agent' && descriptor.runtime?.botMemoryManagementVersion === 1
    ? runtimePersistence.botMemory?.(botScope) : undefined;
  const memoryScope = localBot ? botMemoryDirectoryScope(project, folderBot) : undefined;
  const memoryDirectories = memoryStore?.manage && memoryScope && descriptor.runtime?.botMemoryDirectoryVersion === 1
    ? createWebBotMemoryDirectories(memoryScope, { storageDir, runtimeDirectory, projectId: project.id, persistence: runtimePersistence, createPersistence: createLocalRuntimePersistence }) : undefined;
  const localStorageIdentity = `local:${activityDirectory}`;
  let storageIdentity = '';
  let storageEpoch = 0;
  let storageReset = Promise.resolve();
  let storageInitialization: { epoch: number; promise: Promise<void> } | undefined;
  let storageReady = Boolean(options.runtimePersistence);
  let storageError: string | undefined;
  const ownership = project.projectType === 'bot' ? new ConversationOwnership(() => runtimePersistence,
    id => conversationController?.sessions.find(session => session.id === id)?.agentOwnerId ?? id,
    () => { broadcast(null); conversationController?.recover(); },
    (scope, error) => {
      for (const session of conversationController?.sessions ?? []) if ((session.agentOwnerId ?? session.id) === scope && session.activeRunId) runtime.cancel(session.activeRunId);
      storageReady = false; storageError = String((error as Error).message); broadcast();
    }) : undefined;
  const conversationHistory = ownership ? new ConversationHistory(() => runtimePersistence, ownership) : undefined;
  const isHostConversation = (id: string): boolean => {
    const session = conversationController?.sessions.find(item => item.id === id);
    return !!session && (session.origin === 'host' || !!session.agentOwnerId && !!conversationController?.sessions.some(item => item.id === session.agentOwnerId && item.origin === 'host'));
  };
  const selectAccess = (clientId: string, id: string) => isHostConversation(id) ? ownership!.selectHostHistory(clientId) : ownership!.select(clientId, id);
  const assertLocalConversation = (id: string) => {
    if (isHostConversation(id)) throw new Error(t('Read-only IM history. Continue this conversation in IM.'));
  };
  const backgroundAdmissions = new Set<string>();
  const workflowHistory = project.projectType === 'workflow' ? new WorkflowHistory(() => runtimePersistence, error => {
    storageReady = false; storageError = error.message;
    for (const run of projectController?.runs ?? []) if (run.status === 'running') runtime.cancel(run.id);
    broadcast();
  }) : undefined;
  // Studio can broadcast while the initial account check is still pending.
  let closing: Promise<void> | undefined;
  let broadcastTimer: ReturnType<typeof setTimeout> | undefined;
  let stateRevision = 0;
  const serverInstanceId = randomBytes(16).toString('hex');
  let authRevision = 0;
  let parameterRevision = 0;
  // A live document belongs to the signed-in project and its configuration, not
  // to a particular model catalogue, permission default or temporary AI key.
  let viewRevision = 0;
  let activity: ReturnType<typeof createLocalActivityWriter> | undefined;
  const isProject = project.projectType === 'workflow';
  const isKanban = project.projectType === 'kanban';
  const parameterStates = new Map<string, Record<string, ParamState>>();
  const parameterEpochs = new Map<string, number>();
  const navigationSequences = new Map<string, number>();
  const draftSequences = new Map<string, number>();
  const dirtyDrafts = new Set<string>();
  const selections = new Map<string, string>();
  const clientIds = new WeakMap<ServerResponse, string>();
  const incrementalClients = new WeakSet<ServerResponse>();
  const publicSessionCache = new WeakMap<ConversationSession, {
    revision: number; tokenKey: string; value: ConversationSession;
    msgCount: number; lastMsg: unknown; draft: unknown; pinnedAt: unknown;
    updatedAt: unknown; title: string; activeRunId: unknown; agent: unknown; queueCount: number;
  }>();
  let dirtySessionIds: Set<string> | undefined;
  let dirtySessionFull = false;
  const blockedClients = new Set<ServerResponse>();
  const pendingStates = new Set<ServerResponse>();
  const gitEnabled = project.projectType === 'bot' && !options.remoteViewer && !folderBot?.background && !options.cliBackground;
  const defaultDirectory = localProjectDirectory(storageDir, project.id);
  const defaultGitDirectory = folderBot?.directory ?? project.assistant?.workdir ?? options.workdir
    ?? (canChooseWorkdir || await stat(path.join(defaultDirectory, '.git')).catch(() => undefined) ? defaultDirectory : project.folderPath);
  const gitDirectory = (session: ConversationSession, selected?: string) =>
    folderBot && !session.gitWorktree ? folderBot.directory : session.workdir ?? selected ?? defaultGitDirectory;
  const conversationState = new ConversationState(gitEnabled);
  const gitWorkspace = gitEnabled && hostKind === 'studio' ? new BotGitWorkspace() : undefined;
  const sessionIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
  const rememberSelection = (clientId: string, id: string) => {
    selections.set(clientId, id);
    if (selections.size > 256) selections.delete(selections.keys().next().value!);
  };
  const conversationPages = (ownership || isKanban) ? new ConversationPages(id => {
    ownership?.detach(id);
    kanbanController?.disconnectClient(id);
    for (const client of clients) {
      if (clientIds.get(client) === id) { clients.delete(client); client.end(); }
    }
    broadcast();
  }) : undefined;
  const leavePage = (clientId: string) => {
    conversationPages?.leave(clientId);
    selections.delete(clientId); navigationSequences.delete(clientId);
  };
  const openPage = (clientId: string, previousClientId: unknown) => {
    const page = conversationPages?.touch(clientId);
    if (page && hostKind === 'studio' && ownership && !selections.has(clientId)
      && typeof previousClientId === 'string' && previousClientId !== clientId && sessionIdPattern.test(previousClientId)) {
      // The old document's random client ID is only stored by the same view.
      // Fence its delayed requests even if its keepalive leave arrives last.
      const selectedId = selections.get(previousClientId);
      ownership.handoff(previousClientId, clientId, selectedId ?? conversationController?.activeId);
      leavePage(previousClientId);
      if (selectedId) rememberSelection(clientId, selectedId);
    }
    return page;
  };
  const publicFile = (file: Attachment) => ({ ...file, previewUrl: `${options.mount?.basePath ?? ""}/api/file/${encodeURIComponent(file.id)}` });
  const redactText = (text: string, secrets: readonly string[]): string => {
    let result = text;
    for (const secret of secrets) result = result.replaceAll(secret, '[redacted]');
    return result;
  };
  const publicTransform = (raw: unknown, secrets: readonly string[], key = '', sanitize = true): any => {
    const value = sanitize ? userSettingsJsonReplacer(key, raw) : raw;
    if (typeof value === 'string') return secrets.length ? redactText(value, secrets) : value;
    if (Array.isArray(value)) {
      return value.map((entry, index) => {
        if (sanitize && (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol')) return null;
        return publicTransform(entry, secrets, String(index), sanitize);
      });
    }
    if (value && typeof value === 'object') {
      if (sanitize && typeof (value as { toJSON?: unknown }).toJSON === 'function') {
        return publicTransform((value as { toJSON(k: string): unknown }).toJSON(key), secrets, key, sanitize);
      }
      const record = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [name, entry] of Object.entries(record)) {
        if (sanitize && (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol')) continue;
        let transformed = publicTransform(entry, secrets, name, sanitize);
        if (name === 'url' && typeof transformed === 'string' && /^\/(?:kanban|resource)(?:s|[-/])/.test(transformed) && options.mount) {
          transformed = options.mount.basePath + transformed;
        }
        out[name] = transformed;
      }
      if (typeof out.id === 'string' && /^wf_[a-f0-9]{32}$/.test(out.id) && typeof out.mimeType === 'string') {
        return publicFile(out as unknown as Attachment);
      }
      return out;
    }
    return value;
  };
  const publicValue = (value: unknown): any => publicTransform(value, [], '', false);
  // Preserve project-owned data keys; remove host credentials by their actual values.
  const publicState = (value: unknown) => {
    const secrets = [...sensitiveTokens].filter(Boolean);
    return publicTransform(value, secrets);
  };
  const publicSessionWith = (session: ConversationSession, build: () => ConversationSession): ConversationSession => {
    const secrets = [...sensitiveTokens].filter(Boolean);
    const tokenKey = secrets.join('\0');
    const revision = controller.sessionRevision(session);
    const cached = publicSessionCache.get(session);
    if (revision > 0 && cached && cached.revision === revision && cached.tokenKey === tokenKey
      && cached.msgCount === session.messages.length && cached.lastMsg === session.messages.at(-1)
      && cached.draft === session.draft && cached.pinnedAt === session.pinnedAt
      && cached.updatedAt === session.updatedAt && cached.title === session.title
      && cached.activeRunId === session.activeRunId && cached.agent === session.agent
      && cached.queueCount === (session.queuedInputs?.length ?? 0)) {
      return cached.value;
    }
    const value = publicTransform(build(), secrets) as ConversationSession;
    if (revision > 0) {
      publicSessionCache.set(session, {
        revision, tokenKey, value,
        msgCount: session.messages.length, lastMsg: session.messages.at(-1),
        draft: session.draft, pinnedAt: session.pinnedAt, updatedAt: session.updatedAt,
        title: session.title, activeRunId: session.activeRunId, agent: session.agent,
        queueCount: session.queuedInputs?.length ?? 0,
      });
    }
    return value;
  };
  const publicSession = (session: ConversationSession): ConversationSession => publicSessionWith(session, () => conversationState.session(session));
  const exportData = (value: unknown) => JSON.stringify(redactProjectData(value, [...sensitiveTokens], false), userSettingsJsonReplacer, 2);
  const exportSession = async (session: ConversationSession) => exportData({ ...session, messages: await Promise.all(session.messages.map(async message =>
    ({ ...withoutModelRequest(message), events: conversationHistory ? await conversationHistory.events(session, message) : message.events }))),
    ...(session.agentParameters && { agentParameters: { ...session.agentParameters, folderBotProfile: undefined } }) });
  const sharedState = () => {
    // LLM Bots have no Workflow diagram. Static call definitions can contain the authored system prompt.
    const stateProject = project.conversation?.engine === 'llm' ? { ...publicProject(), definitions: undefined } : publicProject();
    const result = publicState({ type: 'state', serverInstanceId, runtimeStorage: { ready: storageReady, error: storageError }, aggregate: options.mount?.catalog(), project: stateProject, configurationError: configurations.error,
    ...(isKanban ? { kanban: kanbanController!.state(), kanbanViewRevision: viewRevision } : isProject ? projectActions!.state() : { localWorkingFolders, conversationSyncVersion: 2, ...(gitEnabled && { botGit: true, ...(canChooseWorkdir && { botGitFolders: true }) }) }),
    account: platformUi || aiConnection ? { ...account, signInPending: browserLogin.busy || undefined, user: account.user && { userId: account.user.userId, email: account.user.email, displayName: account.user.displayName, avatarUrl: account.user.avatarUrl } } : undefined,
    authenticationRevision: authRevision, parameterRevision, resourceRevision: resources.revision, botCredentials: !!credentialHost,
    ...(settingsHost && { botSettings: settingsAvailable ? 'ready' : 'upgrade', botSettingsChildren: descriptor.runtime?.botSettingsChildVersion === 1 }),
    ...(localBot || settingsHost ? { botArtifactScope: { instance: !!folderBot, label: options.host?.localBotArtifactLabel || project.name } } : {}),
    ...(localBot ? { botArtifacts: artifactStore ? 'ready' : 'upgrade', artifactRemovalRevision,
      botMemory: project.conversation?.engine === 'llm' ? 'unsupported' : memoryStore?.manage ? 'ready' : 'upgrade',
      botMemoryDirectories: memoryScope && { ...memoryScope, selectable: !!memoryDirectories },
      botArtifactScope: { instance: !!folderBot, label: folderBot ? options.host?.localBotArtifactLabel || project.name : project.name } } : {}) });
    // Configuration values are user-owned JSON, including explicitly entered credentials.
    return { ...result, ...(!isKanban && !isProject ? { sessions: conversationState.sessions(controller.sessions, publicSessionWith) } : {}), configurations: configurations.state };
  };
  const clientState = (clientId?: string, pinnedId?: string) => {
    const selectedId = pinnedId ?? selections.get(clientId ?? '');
    const selected = controller?.sessions.find(entry => entry.id === selectedId) ?? (pinnedId ? undefined : controller?.current);
    if (pinnedId && !selected) throw Object.assign(new Error('The conversation view expired. Reopen it.'), { code: 'KANBAN_BRIDGE_SESSION_INVALID' });
    // Pin open pages before navigation changes the persisted default for new pages.
    if (clientId && selected) rememberSelection(clientId, selected.id);
    return publicState({ stateRevision: ++stateRevision,
      ...(kanbanController && { otherKanbanRunning: kanbanController.methods.hasRunningPage(clientId) }),
      ...(selected ? { activeId: selected.id, running: sessionRunning(selected), parameterValues: selected.parameterValues ?? {} } : {}),
      ...(ownership && selected && clientId ? { conversationAccess: selectAccess(clientId, selected.id) } : {}) });
  };
  const state = (clientId?: string, pinnedId?: string) => ({ ...sharedState(), ...clientState(clientId, pinnedId) });
  const writeFrame = (client: ServerResponse, data: string) => {
    if (!client.write(data)) {
      blockedClients.add(client);
      client.once('drain', () => {
        blockedClients.delete(client);
        if (pendingStates.delete(client) && !client.destroyed) writeState(client);
      });
    }
  };
  const writeState = (client: ServerResponse, shared?: string) => {
    // Apply backpressure before constructing, redacting or serializing history.
    if (blockedClients.has(client)) { pendingStates.add(client); return; }
    const base = shared ?? JSON.stringify(sharedState()).slice(0, -1);
    writeFrame(client, `data: ${base},${JSON.stringify(clientState(clientIds.get(client))).slice(1)}\n\n`);
  };
  const writeSessionUpdate = (client: ServerResponse, base: string) => {
    if (blockedClients.has(client)) { pendingStates.add(client); return; }
    writeFrame(client, `data: ${base},${JSON.stringify(clientState(clientIds.get(client))).slice(1)}\n\n`);
  };
  // null changes only selection/access or draft metadata. No transcript needs redacting again.
  const broadcast = (changedSessionId?: string | null) => {
    if (changedSessionId !== undefined && !dirtySessionFull && !isKanban && !isProject) {
      dirtySessionIds ??= new Set();
      if (changedSessionId !== null) dirtySessionIds.add(changedSessionId);
    } else {
      dirtySessionFull = true;
      dirtySessionIds = undefined;
    }
    if (broadcastTimer) { return; }
    broadcastTimer = setTimeout(() => {
      broadcastTimer = undefined;
      const changedIds = dirtySessionFull ? undefined : dirtySessionIds;
      const draftIds = [...dirtyDrafts]; dirtyDrafts.clear();
      dirtySessionIds = undefined;
      dirtySessionFull = false;
      conversationRevision++;
      if (!isKanban) options.mount?.entryChanged?.();
      for (const listener of entryObservers) listener();
      if (ownership && conversationController) ownership.update(conversationController.executingIds,
        new Set(conversationController.sessions.filter(sessionRunning).map(session => session.id)),
        (hostKind === 'studio' || options.cliBackground) && !closing && storageReady ? id => controller.parkIdleAgent(id) : undefined);
      activity?.changed();
      const writable = [...clients].filter(client => {
        if (blockedClients.has(client)) { pendingStates.add(client); return false; }
        return !client.destroyed;
      });
      if (!writable.length) return;
      const incremental = !isKanban && !isProject && changedIds
        ? writable.filter(client => incrementalClients.has(client)) : [];
      const full = incremental.length ? writable.filter(client => !incrementalClients.has(client)) : writable;
      if (incremental.length) {
        const updatedSessions = controller.sessions.filter(session =>
          changedIds!.has(session.id) || !!session.agentOwnerId && changedIds!.has(session.agentOwnerId));
        if (updatedSessions.length || !changedIds!.size) {
          const drafts = draftIds.length ? publicState(controller.sessions.filter(session => draftIds.includes(session.id))
            .map(({ id, draft }) => ({ id, draft }))) : undefined;
          const base = JSON.stringify({ type: 'session-update', serverInstanceId, sessions: updatedSessions.map(publicSession), drafts }).slice(0, -1);
          for (const client of incremental) writeSessionUpdate(client, base);
        } else {
          full.push(...incremental);
        }
      }
      if (full.length) {
        const shared = JSON.stringify(sharedState()).slice(0, -1);
        for (const client of full) writeState(client, shared);
      }
    }, 30);
  };
  let conversationController: ConversationController | undefined;
  let kanbanController: KanbanController | undefined;
  let configurationSignature = '';
  // The built-in assistant has local profiles, not a Server project publication.
  // Its AI connection continues to use the authenticated runtime account.
  const configurations = new ProjectConfigurations(project.assistant ? project.folderPath : projectDir, () => {
    const signature = isKanban ? configurations.kanbanSignature : configurations.signature;
    if(signature!==configurationSignature) {
      configurationSignature=signature;
      viewRevision++;
      project.agentModelPolicy = configurations.state.agentModelPolicy;
      applyUserSettings();
      parameterRevision++;
      parameterStates.clear();
      const previousWebAppConfiguration = project.kanban?.webApp && kanbanController ? JSON.stringify(kanbanController.configuration()) : undefined;
      kanbanController?.configurationChanged(configurations.state);
      if (project.kanban?.webApp && kanbanController && previousWebAppConfiguration !== JSON.stringify(kanbanController.configuration())) {
        webApps = { ...webApps }; delete webApps[project.entryId];
        void kanbanController.setWebAppBinding(undefined);
        options.onWebAppConfigurationChanged?.(project.entryId, kanbanController.configuration());
      }
      conversationController?.configurationChanged();
      resources.clear();
    } else if (kanbanController) {
      // Keep the settings payload current without invalidating the preview for publication metadata.
      kanbanController.workspace = configurations.state;
    }
    broadcast();
  }, () => isLocalBuiltinAssistant(project) ? undefined : connection, project.entryId, () => userSettings,
  path.join(localEntryDirectory(localAccountDirectory(options.accountKey), project.id, project.entryId), 'configurations'));
  await configurations.initialize();
  configurationSignature = isKanban ? configurations.kanbanSignature : configurations.signature;
  project.agentModelPolicy = configurations.state.agentModelPolicy;
  applyUserSettings();
  conversationController = isProject || isKanban ? undefined : new ConversationController(project, runtime, saved, {
    historyCopy,
    git: gitEnabled ? new BotGitReviews(session => isHostConversation(session.id) ? undefined : gitDirectory(session),
      review => publicState(review)) : undefined,
    canRun: session => (!folderBot || (folderBot.background ? session.origin === 'host' && backgroundAdmissions.has(session.id) : !session.origin)) && (ownership?.execute(session.id) ?? true),
    canStart: () => storageReady && account.status !== 'checking',
    canDrain: session => storageReady && account.status !== 'checking' && !session.origin,
    credentialConversationHost,
    credentialAutomaticHost,
    credentialPermissionCeiling: folderBot?.permissionCeiling,
    configurationRevision: () => configurations.state.revision,
    userSettings: () => userSettings,
    folderBotProfile: folderBot?.profileRecord ? () => readFolderBotProfile(folderBot, project.entryId) : undefined,
    independent: session => ownership?.independent(session.id) ?? (() => undefined),
    changed: broadcast,
    log: message => process.stderr.write(`${message}\n`),
    saveNavigation: async (updates, activeId) => {
      if (!storageReady || !conversationHistory) throw new Error(storageError ?? 'Conversation history is not ready.');
      pendingSave = conversationHistory.saveNavigation(updates, activeId, controller.sessions[0]);
      await pendingSave;
      for (const session of updates) dirtyDrafts.add(session.id);
      if (updates.length || activeId) broadcast(null);
    },
    save: (sessions, activeId) => {
      if (!storageReady || !conversationHistory) return Promise.reject(new Error(storageError ?? 'Conversation history is not ready.'));
      pendingSave = conversationHistory.save(sessions, activeId); return pendingSave;
    },
  });
  const controller = conversationController!;
  const botParams = (params: ParamValues) => {
    const fields = projectParameters(project).fields;
    return Object.fromEntries(Object.entries(params).filter(([key]) =>
      (key === 'contextWindow' && !fields.some(field => field.name === 'contextWindow') && fields.some(field => field.name === 'model'))
      || fields.some(field => field.name === key
      && field.fixedValue === undefined && field.userSetting?.mode !== 'fixed'
      && field.name !== 'permissionPolicy' && field.userSetting?.key !== 'agent.permissionPolicy'
      && field.control !== 'password' && !['file','image','audio','video'].includes(field.type))));
  };
  const botProjection = (selected: ConversationSession, revision: number, readOnly: boolean) => {
    return publicState(redactProjectData(conversationProjection(project.entryId,selected,revision,readOnly,botParams(selected.parameterValues?.[''] ?? {}),
      requestId => controller.admitted(selected,requestId)), [...sensitiveTokens]));
  };
  const stopEntryRequest = async (current:ConversationSession,requestId:string) => {
    const queued = current.queuedInputs?.find(item => (item.requestId ?? item.id) === requestId);
    if (queued) await controller.removeQueued(queued.id,current);
    else if (controller.admitted(current,requestId) || current.messages.some(message => message.role === 'assistant'
      && (message.sessionRequestId ?? message.id) === requestId && !messageSettled(message))) await controller.stop(current);
  };
  const entryConversations = controller ? new EntryConversations(controller, async (session, text, submitted) => {
    const auth = authRevision, configuration = parameterRevision;
    const params = { ...session.parameterValues?.[''], ...submitted };
    const parameters = projectParameters(project);
    const resolved = parameters.paramResolver?.enabled ? await runtime.resolveParams(project, { draftText: text, args: projectParamArgs(parameters.fields, params), inputMode: 'form', trigger: { kind: 'init' } }) : { params: {} };
    for (const [name, patch] of Object.entries(resolved.params ?? {})) {
      if (patch.value === null) delete params[name]; else if (patch.value !== undefined) params[name] = patch.value;
    }
    const configurationSelection = await configurations.selection();
    if (auth !== authRevision || configuration !== parameterRevision) throw new Error('The entry configuration or identity changed.');
    return { params, states: resolved.params, configurationSelection };
  }) : undefined;
  const refreshHistory = async (restoreHostId?: string) => {
    // A Studio page can navigate while the host is replacing its connection.
    // Do not acquire a writer or apply drafts to the outgoing projection.
    if (conversationHistory && !storageReady) await storageReset;
    const epoch = storageEpoch;
    if (!storageReady) return;
    const acquired = ownership?.takeAcquired() ?? new Set<string>();
    for (const id of controller?.executingIds ?? []) acquired.delete(id);
    const history = await conversationHistory?.refresh(acquired);
    if (epoch !== storageEpoch || !history) return;
    if (history.drafts) {
      // A different window edited a draft. Retain the existing transcript,
      // execution objects and scroll position in all observing pages.
      for (const update of history.drafts) {
        const entry = controller.sessions.find(session => session.id === update.id);
        if (!entry || ownership!.owns(entry.id)) continue;
        entry.draft = update.draft;
        dirtyDrafts.add(entry.id);
      }
      if (dirtyDrafts.size) broadcast(null);
      return;
    }
    if (!history.sessions) return;
    const local = new Map(controller.sessions.map(session => [session.id, session]));
    const merged = history.sessions.map(session => {
      if (ownership!.owns(session.id) && !acquired.has(ownership!.scope(session.id)) && local.has(session.id)) return local.get(session.id)!;
      delete session.activeRunId;
      if (!folderBot?.background) for (const message of session.messages) if (message.status === 'running' && message.runId && message.args && project.conversation?.recovery?.enabled) message.recovering = true;
      return session;
    });
    for (const session of controller.sessions) if (!merged.some(item => item.id === session.id) && ownership!.owns(session.id)) merged.push(session);
    rememberedWorkdir = history.lastWorkdir;
    if (!merged.length) { if (await syncRememberedWorkdir()) broadcast(); return; }
    controller.sessions.splice(0, controller.sessions.length, ...merged);
    await syncRememberedWorkdir();
    if (epoch !== storageEpoch) return;
    const reloaded = merged.filter(session => session !== local.get(session.id));
    controller.restoreAgentState(reloaded);
    if (!merged.some(session => session.id === controller.activeId)) controller.activeId = merged[0].id;
    const restored = reloaded.find(session => session.id === restoreHostId && session.origin === 'host');
    if (restored) {
      // Only the background host holding this conversation's lock can settle
      // an interrupted run; a read-only window may be observing a live run.
      controller.restoreInterruptedSessions([restored]);
      await controller.persist();
    }
    broadcast();
  };
  const workspace: WorkspaceContract = { version: 1, runs: [], drafts: {} };
  let workflowAccess: StudioHistoryAccess | undefined;
  const projectController = isProject ? new Controller(project, runtime, workspace!, {
    historyCopy,
    changed: broadcast, legacy: saved.sessions, journal: workflowHistory?.journal,
    // Enqueue after the durable save. A stop action may itself be waiting for the task to finish.
    entrySettled: () => { void workflowAccess?.refresh().catch(error => process.stderr.write(`Workflow history: ${String(error)}\n`)); },
    log: message => process.stderr.write(`${message}\n`),
    save: workspace => {
      if (!storageReady || !workflowHistory) return Promise.reject(new Error(storageError ?? 'Workflow history is not ready.'));
      pendingSave = workflowHistory.save(workspace); return pendingSave;
    },
  }) : undefined;
  workflowAccess = (hostKind === 'studio' || options.cliBackground || options.sharedCliHistory) && projectController && workflowHistory
    ? new StudioHistoryAccess(workflowHistory, projectController, () => storageReady && !closing, broadcast,!!options.cliBackground) : undefined;
  const projectActions = projectController ? createProjectActions(projectController, runtime, project, () => authRevision, broadcast, !!workflowAccess, publicState) : undefined;
  const entryWorkflows = projectController ? new EntryWorkflows(projectController, project, runtime, options.cliBackground ? historyCopy : undefined) : undefined;
  const scheduleKey = hostKind === 'studio' && !options.host?.assistant && !folderBot ? options.host?.workflowScheduleKey : undefined;
  const schedule = scheduleKey && projectController && workflowHistory ? workflowScheduleHandler(project, projectController, workflowHistory,
    () => storageReady && !closing && !configurations.state.profilePolicy) : undefined;
  kanbanController = isKanban ? new KanbanController(project, runtime, storageDir, {
    boards: options.remoteViewer ? undefined : options.mount?.boards,
    userId: () => account.user?.userId,
    openRunView: options.mount?.openRunView && ((target, signal) => options.mount!.openRunView!({
      projectId: project.id, entryId: project.entryId, userId: account.user?.userId, signal }, target)),
    webAppBinding: () => webApps[project.entryId],
    webAppLogin: options.onWebAppLogin ? configuration => options.onWebAppLogin!(project.entryId, configuration) : undefined,
    changed: broadcast, emit: (message, owner) => {
      for (const client of clients) if (!owner || clientIds.get(client) === owner) client.write(`data: ${JSON.stringify(message)}\n\n`);
    },
    connection: () => connection, log: message => process.stderr.write(`${redactProjectData(message, [...sensitiveTokens], false)}\n`),
  }) : undefined;
  if (kanbanController) kanbanController.configurationChanged(configurations.state);
  if (kanbanController) { try { await kanbanController.initialize(); } catch (error) { configurations.close(); resources.close(); await kanbanController.close(); runtime.dispose(); throw error; } }
  const stopForAuthentication = async () => {
    if (conversationController) {
      const executing = conversationController.executingIds;
      for (const session of conversationController.sessions) {
        // Stop only local work. Stopping idle or read-only history can reopen
        // saved Agent state or isolate a fork owned by another window.
        const pending = ownership?.owns(session.id) && (sessionRunning(session) || session.agentCommands?.length
          || session.messages.some(message => !messageSettled(message) || message.recovering));
        if (executing.has(session.id) || pending) await conversationController.stop(session, undefined, { terminateWorker: true });
      }
    }
    if (projectController) { await projectController.stop('Workflow login changed.'); }
  };
  const resetRuntimeStorage = () => {
    const epoch = ++storageEpoch;
    storageReady = !conversationHistory && Boolean(options.runtimePersistence); storageIdentity = ''; storageError = undefined;
    const resetting = storageReset.then(async () => {
      await conversationHistory?.reset(); await workflowHistory?.reset(); await ownership?.reset();
      const history = await conversationHistory?.read();
      const runs = await workflowHistory?.read();
      if (epoch !== storageEpoch) return;
      if (history) {
        conversationController!.replace(history);
        rememberedWorkdir = history.lastWorkdir;
        await syncRememberedWorkdir();
        if (epoch !== storageEpoch) return;
        // The local account directory is already fixed by the host. Remote
        // verification must not block local edits or reload over them later.
        storageIdentity = localStorageIdentity;
        storageReady = true;
      }
      if (runs) projectController?.replace(runs, { observing: !!workflowAccess });
      // CLI Web sign-in reloads the same local history; keep its per-page selection.
      if (hostManaged || signedOut) selections.clear();
      if (history) broadcast();
    });
    storageReset = resetting.catch(() => undefined); return resetting;
  };
  const initializeRuntimeStorage = (): Promise<void> => {
    if (storageIdentity === localStorageIdentity && storageReady) return Promise.resolve();
    const epoch = storageEpoch;
    if (storageInitialization?.epoch === epoch) return storageInitialization.promise;
    if (conversationController?.hasRuns || projectController?.runs.some(run => run.status === 'running')) return Promise.resolve();
    const initializing = (async () => {
    await storageReset;
    if (epoch !== storageEpoch) return;
    if (storageIdentity === localStorageIdentity && storageReady) return;
    try {
      const history = await conversationHistory?.read();
      const runs = await workflowHistory?.read();
      if (epoch !== storageEpoch) return;
      if (history) {
        conversationController?.replace(history);
        rememberedWorkdir = history.lastWorkdir;
        await syncRememberedWorkdir();
        if (epoch !== storageEpoch) return;
      }
      if (runs) projectController?.replace(runs, { observing: !!workflowAccess });
      // Kanban has no history to load, but its entry router still needs the ready identity.
      storageIdentity = localStorageIdentity; storageReady = true; storageError = undefined;
    } catch (error) {
      if (epoch !== storageEpoch) return;
      storageReady = false; storageError = String((error as Error).message);
      process.stderr.write(`Runtime history: ${storageError}\n`);
    }
    })().finally(() => { if (storageInitialization?.promise === initializing) storageInitialization = undefined; });
    storageInitialization = { epoch, promise: initializing }; return initializing;
  };
  const prepareRuntimeForAuthentication = async (epoch: number, resetStorage: boolean): Promise<boolean> => {
    try {
      await stopForAuthentication();
      if (epoch !== authEpoch) return false;
      if (resetStorage) await resetRuntimeStorage();
      return epoch === authEpoch;
    } catch {
      if (epoch === authEpoch) {
        // Even the same credentials must retry the unfinished runtime transition.
        authIdentity = undefined;
        account = { ...account, status: 'error', user: undefined, expiresAt: undefined, error: t('Sign-in failed.'), revision: account.revision + 1 };
        process.stderr.write('Workflow web authentication failed while updating local runtime state.\n');
        broadcast();
      }
      return false;
    }
  };
  const refreshAuth = async (force = false) => {
    if ((browserLogin.busy) && !force) { return; }
    if (options.remoteViewer) {
      aiConnection = options.initialPlatform?.ai;
      if (aiConnection) sensitiveTokens.add(aiConnection.accessToken);
      account = { ...account, aiConfigured: !!aiConnection, aiServerUrl: aiConnection?.serverUrl };
      await initializeRuntimeStorage();
      return;
    }
    const readingEpoch = authEpoch;
    const projectAuth = hostManaged ? hostConnection : projectOnline && !signedOut ? (force ? await readOnlineConnection('project') : options.initialPlatform?.project) : undefined;
    if (readingEpoch !== authEpoch) { return; }
    const serverUrl = projectAuth?.serverUrl, token = projectAuth?.accessToken;
    const aiAuth = hostManaged ? hostAiConnection : options.initialPlatform?.ai;
    const aiServerUrl = aiAuth?.serverUrl, aiToken = aiAuth?.accessToken;
    if (token) { sensitiveTokens.add(token); }
    if (aiToken) { sensitiveTokens.add(aiToken); }
    const identity = serverUrl && token && !signedOut ? JSON.stringify([serverUrl, token]) : '';
    const aiChanged = aiConnection?.serverUrl !== aiServerUrl || aiConnection?.accessToken !== aiToken;
    if (aiChanged) {
      aiConnection = aiAuth;
      authRevision++;
      parameterStates.clear();
      account = { ...account, aiConfigured: !!aiAuth, aiServerUrl, revision: account.revision + 1 };
      broadcast();
    }
    if (!force && identity === authIdentity) {
      await initializeRuntimeStorage();
      return;
    }
    const epoch = ++authEpoch;
    authCheck?.abort();
    const check = authCheck = new AbortController();
    const changed = identity !== authIdentity;
    authIdentity = identity;
    const candidate = identity && serverUrl && token ? { serverUrl: serverUrl.replace(/\/+$/, ''), accessToken: token } : undefined;
    if (changed || !connection) {
      account = { status: candidate ? 'checking' : 'signed-out', serverUrl: serverUrl || defaultServerUrl(),
        aiServerUrl, aiConfigured: !!aiAuth, revision: account.revision + 1 };
      broadcast();
    }
    if (changed) {
      resources.clear();
      connection = undefined;
      viewRevision++;
      authRevision++;
      parameterStates.clear();
      projectActions?.invalidate();
      if (authenticationInitialized) {
        kanbanController?.authenticationChanged();
        if (!await prepareRuntimeForAuthentication(epoch, true)) return;
      }
      if (epoch !== authEpoch) { return; }
    }
    if (candidate) {
      let unauthorized = false;
      try {
        const response = await fetch(`${candidate.serverUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${candidate.accessToken}`, 'X-SteamHarness-Client-Entry':'cli-web' }, signal: AbortSignal.any([check.signal, AbortSignal.timeout(10_000)]), redirect: 'error' });
        unauthorized = response.status === 401;
        const result = await response.json();
        if (epoch !== authEpoch) { return; }
        const profile = result.data?.profile;
        if (!response.ok || result.errCode !== 0 || typeof profile?.userId !== 'string' || !profile.userId || (profile.email !== null && typeof profile.email !== 'string') || typeof profile.displayName !== 'string') { throw new Error('Workflow login is invalid or expired.'); }
        // A successful recheck of the same principal must not discard live view proofs.
        if (!connection || account.user?.userId !== profile.userId) {
          viewRevision++;
          authRevision++;
          parameterStates.clear();
          projectActions?.invalidate();
          kanbanController?.authenticationChanged(false);
        }
        connection = candidate;
        const next: AccountState = { ...account, status: 'authenticated', user: profile, expiresAt: result.data.principal?.expiresAt, error: undefined };
        if (JSON.stringify(next) !== JSON.stringify(account)) account = { ...next, revision: account.revision + 1 };
      } catch (error) {
        if (epoch !== authEpoch) { return; }
        const wasAuthenticated = !!connection;
        connection = undefined;
        resources.clear();
        if (wasAuthenticated) kanbanController?.authenticationChanged();
        if (!changed && wasAuthenticated) {
          viewRevision++;
          authRevision++; parameterStates.clear(); projectActions?.invalidate();
          if (!await prepareRuntimeForAuthentication(epoch, false)) return;
        }
        if (epoch !== authEpoch) { return; }
        account = { ...account, status: unauthorized ? 'expired' : 'error', user: undefined, expiresAt: undefined, error: String((error as Error).message), revision: account.revision + 1 };
      }
    } else { connection = undefined; }
    await initializeRuntimeStorage();
    broadcast();
  };
  await initializeRuntimeStorage();
  if (options.initialPlatform?.project || options.initialPlatform?.ai || hostConnection || hostAiConnection) await refreshAuth();
  authenticationInitialized = true;
  const { capability, cookie } = credentials;
  let origin = '';
  const signInReturnUrl = () => new URL(`${options.mount?.basePath ?? ''}/`, origin).href;
  let signInHandoff: { state: string; previousClientId: string; ticket: string; selectedId?: string } | undefined;
  const json = (response: ServerResponse, status: number, value: unknown) => { response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(value)); };
  const authMatches = (value: string) => { const a = Buffer.from(value), b = Buffer.from(capability); return a.length === b.length && timingSafeEqual(a, b); };
  const readBody = async (request: IncomingMessage, limit = 72 * 1024 * 1024): Promise<Message> => {
    let size = 0; const chunks: Buffer[] = [];
    for await (const chunk of request) { size += chunk.length; if (size > limit) { throw new Error(limit === 72 * 1024 * 1024 ? 'Request exceeds 72 MiB.' : 'Request exceeds the size limit.'); } chunks.push(chunk); }
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) { throw new Error('Invalid request.'); }
    return value;
  };
  const readAttachments = async (files: unknown, sessionId = controller.activeId): Promise<Attachment[]> => {
    if (!Array.isArray(files) || files.length > 32) { throw new Error('Invalid attachments.'); }
    return Promise.all(files.map(async file => {
      if (typeof file?.id !== 'string') throw new Error('Invalid attachment.');
      const { reference, path } = await runtime.readFile(project, file.id);
      if (reference.conversationId !== sessionId) throw new Error('Attachment belongs to another conversation.');
      return { ...reference, path };
    }));
  };
  const findResourceCard = (reference: ResourceCardReference, purpose: 'preview' | 'entry' = 'preview') => {
    let items, scopeId, source: ResourceCardReference;
    if (projectController) {
      const run = projectController.runs.find(run => run.id === reference.runId);
      if (!run) { throw new Error(t('Run no longer exists.')); }
      items = runResourceItems(run.items, run.entryCards); scopeId = run.scopeId;
      source = { runId: run.id, cardId: reference.cardId };
    } else {
      const current = reference.sessionId ? conversationController?.sessions.find(entry => entry.id === reference.sessionId) : conversationController?.current;
      if (!current || purpose==='entry' && (current.origin || isHostConversation(current.id))) { throw new Error(t('Conversation no longer exists.')); }
      items = current.messages.find(answer => answer.id === reference.messageId)?.items ?? []; scopeId = current.id;
      source = { sessionId: current.id, messageId: reference.messageId, cardId: reference.cardId };
    }
    const card = conversationResourceCards(items, project.id, project.entryId, scopeId, 'local').find(card => card.id === reference.cardId);
    if (!card || (purpose === 'entry' ? !card.entryLink || options.remoteViewer : card.entryLink && (card.kind !== 'kanban' || !!card.dependency))) {
      throw new Error(t('This resource no longer exists.'));
    }
    return { card, reference: source, inspectedDirectory: isLocalBuiltinAssistant(project) ? inspectedCardDirectory(items, card, project.id) : undefined };
  };
  // A native click supplies only the owner and card ID. Never take a destination
  // URL, project, conversation or child run from a project frame.
  const resolveEntryCard = async (reference: ResourceCardReference, message: Message) => {
    const {card,reference:source} = findResourceCard(reference,'entry');
    const {target,dependency} = card;
    const epoch = authRevision;
    const kind = card.kind === 'bot' ? 'bot' : card.kind === 'run' ? 'workflow' : 'kanban';
    const entryId = target.entryId!;
    const read = async (input:Record<string,unknown>) => {
      if (!options.mount || options.remoteViewer || closing || epoch !== authRevision) throw projectError('PROJECT_HOST_UNAVAILABLE');
      const actor = {userId:account.user?.userId,isSystemAdmin:false};
      if (!dependency) return options.mount.preview?.(target,{kind,...input},actor);
      const result = await options.mount.invokeEntry!({action:'project',actor,projectId:project.id,entryId,sourceEntryId:project.entryId,
        sourceConversationId:source.sessionId ?? source.runId,sourceRunId:dependency.sourceRunId,
        input:{entryId,kind,alias:dependency.alias,bindingId:dependency.bindingId,
          input:{[kind==='bot'?'type':'action']:'mount',entryId,...input}}}) as import('@steamharness/project-manifest').ProjectResult;
      if (result.bindingId !== dependency.bindingId) throw projectError('PROJECT_BINDING_CHANGED');
      return result.value;
    };
    if (message.type==='preview-entry-card' && message.bridge) {
      if (kind!=='kanban' || dependency) throw projectError('PROJECT_CAPABILITY_DENIED');
      const call=parseKanbanBridgeCall(message.bridge);
      if (call.operation!=='entries.workflow' || call.input.action!=='call') throw projectError('PROJECT_CAPABILITY_DENIED');
      const value=await readLocalEntryResource(runtime,project,String(call.input.entryId),
        {entrypointId:call.input.entrypointId},AbortSignal.timeout(30000),call.input.params as Record<string,unknown>);
      if (epoch!==authRevision || closing || JSON.stringify(findResourceCard(source,'entry').card)!==JSON.stringify(card)) throw projectError('PROJECT_BINDING_CHANGED');
      return {type:'entry-bridge',requestId:message.requestId,value:publicState(redactProjectData(value,[...sensitiveTokens]))};
    }
    const open = message.type === 'open-entry-card';
    const preview = await read({mode:kind==='kanban' && (open || message.check) ? 'check' : 'preview',
      sessionId:target.conversationId,requestId:target.requestId,runId:target.runId}) as EntryPreview;
    if (closing || epoch!==authRevision || !preview || JSON.stringify(findResourceCard(source,'entry').card)!==JSON.stringify(card)) {
      throw new Error(t('This resource no longer exists.'));
    }
    if (open) return {type:'entry-target',requestId:message.requestId,target,params:card.params,...(dependency && {dependency,reference:source,title:card.title,projectCard:preview.projectCard}),...(message.workbench===true && {workbench:true})};
    if (preview.board) {
      if (dependency) {
        const relay:BoardAssetReader = async (path,frame) => await read({mode:'asset',path,frame}) as Awaited<ReturnType<BoardAssetReader>>;
        entryBoards.bind(preview.board.nonce,relay);
      }
      preview.board.path = '/entries/' + (dependency ? project.entryId : entryId) + preview.board.path;
    }
    return {type:'entry-preview',requestId:message.requestId,preview,params:card.params};
  };
  const handleMessage = async (message: Message, allowDelivery = false, allowCredentials = false, page?: AbortSignal, pinnedId?: string): Promise<Message[]> => {
    const checkPage = () => { if (page?.aborted) throw new Error(t('Connection changed.')); };
    const replyState = () => { checkPage(); return state(message.clientId, pinnedId); };
    const held: Array<() => void> = [];
    try {
    checkPage();
    if (message.applicationId && message.applicationId !== `${project.id}:${project.entryId}`) { throw new Error(t('The application ID changed. The new application is opening.')); }
    if (typeof message.type !== 'string') { throw new Error('Invalid message.'); }
    if (message.projectUri && message.projectUri !== project.uri) { throw new Error('Project changed.'); }
    if (message.type === 'project-reload') {
      if (!options.mount?.reloadProject) throw new Error(t('Project reload is unavailable.'));
      return [{ type: 'project-reloaded', entryId: await options.mount.reloadProject() }];
    }
    if (message.type === 'conversation-open-folder') {
      const unavailable = () => new Error(t('Unable to open the working folder.'));
      if (!localWorkingFolders || pinnedId || typeof message.id !== 'string') throw unavailable();
      await refreshHistory();
      checkPage();
      const selected = conversationController?.sessions.find(session => session.id === message.id && !session.origin);
      const directory = selected?.gitWorktree ? selected.workdir : folderBot?.directory ?? selected?.workdir;
      if (!directory || !path.isAbsolute(directory) || !(await stat(directory).catch(() => undefined))?.isDirectory()) throw unavailable();
      checkPage();
      const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
      const child = spawn(command, [directory], { detached: true, shell: false, stdio: 'ignore' });
      await new Promise<void>((resolve, reject) => {
        child.once('error', () => reject(unavailable()));
        child.once('spawn', resolve);
      });
      child.unref();
      return [];
    }
    if (message.type === 'login' || message.type === 'cancel-login') {
      if (!projectOnline) throw new Error('Run workspace login, then start web with --online project.');
      if (hostManaged) { throw new Error(t('Manage this account through Studio.')); }
      if (message.type === 'cancel-login') { browserLogin.cancel(); return []; }
      if (process.env.STEAMHARNESS_SERVER_ADMIN_KEY !== undefined) { throw new Error('This session is supplied by the host. Sign in through the host.'); }
      if (message.email !== undefined || message.password !== undefined) throw new Error(t('Use browser sign-in.'));
      signedOut = false;
      const signIn = await browserLogin.start(String(message.serverUrl), signInReturnUrl());
      if (!signIn) return [];
      const { clientId, returnTicket } = message;
      if (typeof clientId === 'string' && typeof returnTicket === 'string' && sessionIdPattern.test(clientId) && sessionIdPattern.test(returnTicket)) {
        // The return ticket is local to the initiating tab and separate from its new connection ID.
        signInHandoff = { state: signIn.state, previousClientId: clientId, ticket: returnTicket, selectedId: selections.get(clientId) };
      }
      return [{ type: 'login-started', signIn }];
    }
    if (message.type === 'project-server-check') return [replyState(), { type: 'project-server-checked', requestId: message.requestId }];
    if (message.type === 'project-server-open') {
      if (!connection) throw new Error(t('Please sign in to the project Server.'));
      const selected = connection;
      const url = await projectServerBrowserLink(selected, project.id);
      if (connection?.serverUrl !== selected.serverUrl || connection.accessToken !== selected.accessToken) throw new Error(t('The project or account changed. Check the connection again.'));
      return [{ type: 'project-server-open-url', url }];
    }
    if (message.type === 'ready') await configurations.refresh().catch(() => undefined);
    if (message.type === 'kanban-refresh') {
      await configurations.refresh();
      if (kanbanController) { const replies = await kanbanController.handle(message); return [replyState(), ...replies]; }
    }
    if (message.type === 'project-configuration') {
      return [{ type: 'project-configuration-result', requestId: message.requestId, value: await configurations.dispatch(message.call) }];
    }
    if (message.type === 'project-ai-catalog') {
      const epoch = authEpoch, revision = authRevision;
      const value = await loadAgentModelCatalog(runtimeConnection());
      if (epoch !== authEpoch || revision !== authRevision) throw new Error('Account changed. Refresh AI models.');
      return [{ type: 'project-ai-catalog-result', requestId: message.requestId, value }];
    }
    if (message.type === 'set-last-workdir') {
      if (!canChooseWorkdir || options.remoteViewer || folderBot?.background || pinnedId) return [];
      if (message.workdir !== null && (typeof message.workdir !== 'string' || !path.isAbsolute(message.workdir) || message.workdir.length > 4096)) {
        throw new Error(t('Choose a valid folder.'));
      }
      if (message.workdir === null) {
        await updateRememberedWorkdir(null);
      } else {
        const candidate = await realpath(message.workdir).catch(() => undefined);
        if (!candidate || !(await stat(candidate).catch(() => undefined))?.isDirectory()) throw new Error(t('Choose a valid folder.'));
        const matched = await matchWorkspaceOption(message.workdir, candidate);
        const managed = matched ? undefined : (await isManagedWorkspaceFolder(candidate) ? candidate : undefined);
        await updateRememberedWorkdir(matched ?? managed ?? message.workdir);
      }
      return [replyState(), { type: 'last-workdir-updated', projectUri: project.uri, requestId: message.requestId, workdir: resolvedRememberedWorkdir ?? null }];
    }
    if (message.type === 'project-mention-files') {
      if (project.projectType !== 'bot' || typeof message.requestId !== 'string' || message.requestId.length > 256
        || typeof message.query !== 'string' || message.query.length > 256 || /[\0\r\n]/.test(message.query)) throw new Error('Invalid file reference search.');
      const session = typeof message.sessionId === 'string'
        ? conversationController?.sessions.find(item => !item.origin && item.id === message.sessionId)
        : undefined;
      const sessionWorkdir = session?.workdir
        ?? (!session?.messages.length ? await resolveRegisteredConversationWorkdir(message.workdir) : undefined);
      return [{ type: 'project-mention-files-result', requestId: message.requestId, value: await projectMentionFiles(project, message.query, sessionWorkdir) }];
    }
    if (message.type === 'project-skills') {
      if (typeof message.requestId !== 'string' || message.requestId.length > 256
        || message.skillId !== undefined && (typeof message.skillId !== 'string' || message.skillId.length > 8192)) throw new Error('Invalid skill request.');
      const entrypointId = message.entrypointId || project.defaultEntrypoint;
      if (entrypointId !== undefined && (typeof entrypointId !== 'string' || !project.entrypoints.some(entry => entry.id === entrypointId))) throw new Error('Unknown entrypoint.');
      if (!runtime.listSkills || !runtime.readSkill) throw new Error(t('Skill preview is unavailable. Update the project runtime.'));
      const value = message.skillId === undefined ? await runtime.listSkills(project, entrypointId) : await runtime.readSkill(project, message.skillId, entrypointId);
      return [{ type: 'project-skills-result', requestId: message.requestId, value }];
    }
    if (message.type === 'project-configuration-upload') {
      const current = await configurations.refresh(), revision = authRevision;
      if (message.revision !== current.revision) throw new Error('Configuration changed. Refresh before saving your draft.');
      if (!current.configurations.some(item => item.id === message.id)) throw new Error('Configuration no longer exists.');
      const field = current.fields.find(item => item.name === message.key);
      if (field?.type !== 'file') throw new Error('Invalid configuration file field.');
      if(!configurationCapability(current,field).editable)throw new Error('Configuration is locked by the author.');
      const reference = await uploadConfigurationFile(project.id, field, message.file, connection, { entryId: project.entryId, target: current.template?.projectVersion });
      if (revision !== authRevision) throw new Error('Account changed. Select the file again.');
      return [{type:'project-configuration-upload-result',requestId:message.requestId,value:reference}];
    }
    if (['preview-entry-card','open-entry-card'].includes(message.type)) {
      return [await resolveEntryCard(message as ResourceCardReference,message)];
    }
    if (message.type === 'resource-data') {
      try { return [{ type: 'resource-data', requestId: message.requestId, data: resources.get(String(message.id)) }]; }
      catch (error) { if (!message.reference) { throw error; } }
    }
    if (['resource-data', 'resource-refresh'].includes(message.type)) {
      // Only a saved card may restore an expired preview; never accept a client-supplied resource target.
      const saved = message.reference ? findResourceCard(message.reference) : undefined;
      const preview = await resources.open(saved?.card ?? resources.get(String(message.id)).card, saved?.inspectedDirectory);
      return [{ type: 'resource-data', requestId: message.requestId, id: preview.id, data: preview.data }];
    }
    if (message.type === 'resource-bridge') { return [{ type: 'resource-bridge', requestId: message.requestId, value: await resources.bridge(String(message.id), message.call) }]; }
    if (message.type === 'resource-method-state') { return [{ type: 'resource-method-state', requestId: message.requestId, messages: resources.methodState(String(message.id), message) }]; }
    if (message.type === 'resource-method-reply') { resources.methodReply(String(message.id), message); return []; }
    if (message.type === 'resource-method-close') { resources.methodClose(String(message.id), message); return []; }
    if (message.type === 'resource-kanban-diagnostics') { return [{ type: 'kanban-diagnostics-result', requestId: message.requestId, value: await resources.diagnostics(message.target) }]; }
    if (message.type === 'resource') {
      if (!['open', 'inline', 'window', 'project', undefined].includes(message.action)) { throw new Error(t('Invalid resource action.')); }
      const { card, reference, inspectedDirectory } = findResourceCard(message as ResourceCardReference);
      const preview = await resources.open(card, inspectedDirectory);
      return [{ type: 'resource-preview', requestId: message.requestId, cardId: card.id, action: message.action ?? 'open',
        id: preview.id, url: `${preview.url}&resourceRef=${encodeURIComponent(JSON.stringify(reference))}`, card, project: preview.data.project }];
    }
    if (kanbanController && !['ready', 'verify', 'logout', 'usage'].includes(message.type)) { return kanbanController.handle(message); }
    if (projectActions && !['ready', 'verify', 'logout', 'usage'].includes(message.type)) {
      const action = () => projectActions.handle(message);
      const read = ['workflow-history', 'workflow-select', 'workflow-output-page', 'workflow-trace', 'workflow-export'].includes(message.type);
      // A stop must still cancel the locally running operation while a resolver holds the queue.
      if (workflowAccess && message.type === 'workflow-stop' && workflowHistory?.ownsHistory && projectController?.running) return publicValue(await action());
      return publicValue(await (workflowAccess ? workflowAccess.run(read ? 'read' : 'write', action) : action()));
    }
    if (message.type === 'conversation-takeover') {
      await refreshHistory();
      const id = message.sessionId;
      const session = typeof id === 'string' && controller?.sessions.find(entry => entry.id === id);
      if (!ownership || !page || !session || folderBot?.background || session.origin || archivedConversation(project, session)
        || selections.get(message.clientId) !== id) throw new Error(t('Conversation no longer exists.'));
      await ownership.acquire(id);
      checkPage();
      if (selections.get(message.clientId) !== id) throw new Error(t('Conversation no longer exists.'));
      ownership.takeOver(id, message.clientId, message.writerVersion);
      return [replyState(), { type: 'conversation-taken-over', projectUri: project.uri, sessionId: id, requestId: message.requestId }];
    }
    if (message.type === 'navigate' || message.type === 'conversation-draft') {
      const draftOnly = message.type === 'conversation-draft';
      const id = draftOnly ? message.sessionId : message.id;
      const incoming = draftOnly ? [{ id, create: message.create === true, draft: message.draft }] : message.updates;
      if (!conversationController || typeof id !== 'string' || !Array.isArray(incoming) || incoming.length > 1000
        || typeof message.clientId !== 'string' || !sessionIdPattern.test(message.clientId) || !Number.isSafeInteger(message.requestId) || message.requestId < 1) { throw new Error('Invalid conversation navigation.'); }
      const selecting = !draftOnly && !pinnedId && message.selectionOnly === true && !incoming.length;
      if (!selecting || !storageReady || !controller.sessions.some(item => item.id === id)) await refreshHistory();
      checkPage();
      if (draftOnly && (!page || pinnedId || message.create !== true && !controller.sessions.some(item => item.id === id))) throw new Error(t('Conversation no longer exists.'));
      if (draftOnly) assertLocalConversation(id);
      const deferredDraftIds: string[] = [];
      const reply = () => {
        checkPage();
        if (draftOnly) return [{ type: 'draft-saved', requestId: message.requestId, sessionId: id, projectUri: project.uri, deferred: deferredDraftIds.includes(id) }];
        const receipt = { type: 'navigated', requestId: message.requestId, activeId: selections.get(message.clientId) ?? conversationController.activeId,
          ...(deferredDraftIds.length && { deferredDraftIds }) };
        if (selecting) {
          return [{ ...receipt, ...clientState(message.clientId), serverInstanceId }];
        }
        return [replyState(), receipt];
      };
      // Selecting another conversation never supersedes an admitted draft write or vice versa.
      const sequences = draftOnly ? draftSequences : navigationSequences;
      const sequenceKey = draftOnly ? JSON.stringify([message.clientId, id]) : message.clientId;
      if (message.requestId < (sequences.get(sequenceKey) ?? 0)) return reply();
      sequences.delete(sequenceKey); sequences.set(sequenceKey, message.requestId);
      if (sequences.size > 1024) sequences.delete(sequences.keys().next().value!);
      if (selecting) {
        if (!controller.sessions.some(item => item.id === id)) throw new Error(t('Conversation no longer exists.'));
        // Per-page selection is already authoritative. Updating the default
        // for future pages may wait for storage without holding this receipt.
        rememberSelection(message.clientId, id);
        const receipt = reply();
        void conversationController.navigate(id, []).catch(error => process.stderr.write(`Conversation selection: ${String(error)}\n`));
        return receipt;
      }
      const ids = new Set<string>();
      const updates = incoming.map((update: Message) => {
        if (typeof update?.id !== 'string' || ids.has(update.id) || update.create && !sessionIdPattern.test(update.id)
          || typeof update.draft?.text !== 'string' || update.draft.text.length > 100_000 || update.draft.editingQueueId !== undefined && typeof update.draft.editingQueueId !== 'string') { throw new Error('Invalid conversation draft.'); }
        const files: unknown = update.draft.attachments;
        if (!Array.isArray(files) || files.length > 32 || files.some(file => typeof file?.id !== 'string')) throw new Error('Invalid attachments.');
        ids.add(update.id);
        const references = pathReferences(update.draft.references);
        return { id: update.id, create: update.create === true, draft: { text: update.draft.text, editingQueueId: update.draft.editingQueueId, attachments: files, ...(references.length ? { references } : {}) } };
      });
      if (sequences.get(sequenceKey) === message.requestId) {
        const writable: ConversationDraftUpdate[] = [];
        for (const update of updates) {
          const session = controller.sessions.find(session => session.id === update.id);
          if (isHostConversation(update.id)) continue;
          const resolveDraft = async () => ({ ...update.draft, attachments: await readAttachments(update.draft.attachments, update.id) });
          try {
            if (ownership) held.push(await ownership.edit(update.id, message.clientId, checkPage));
          }
          catch (error) {
            if (!session || (error as { code?: string }).code !== 'CONVERSATION_OWNED_ELSEWHERE') throw error;
            // Only clients that keep unacknowledged drafts may proceed without saving one.
            const defer = draftOnly || message.deferConflictingDrafts === true;
            if (JSON.stringify(defer ? update.draft : await resolveDraft()) !== JSON.stringify(session.draft)) {
              if (!defer) throw error;
              deferredDraftIds.push(update.id);
            }
            continue;
          }
          writable.push({ ...update, draft: await resolveDraft() });
        }
        await refreshHistory();
        checkPage();
        if (sequences.get(sequenceKey) !== message.requestId) return reply();
        if (draftOnly) assertLocalConversation(id);
        if (!draftOnly || writable.length) await conversationController.navigate(id, writable.filter(update => !isHostConversation(update.id)), !draftOnly && !pinnedId);
        if (!draftOnly && !page?.aborted && sequences.get(sequenceKey) === message.requestId) rememberSelection(message.clientId, id);
      }
      return reply();
    }
    if (ownership && (message.type === 'ready' || message.type === 'select')) {
      // IM history can arrive from another process and must never take a page writer.
      await refreshHistory();
      const selectedId = message.type === 'select' ? String(message.id) : selections.get(message.clientId ?? '') ?? controller.activeId;
      if (!isHostConversation(selectedId) && controller.sessions.some(session => session.id === selectedId)) await ownership.acquire(selectedId);
    }
    await refreshHistory();
    checkPage();
    const replies: Message[] = [];
    let current = (message.sessionId ? conversationController?.sessions.find(entry => entry.id === message.sessionId) : conversationController?.current) as ConversationSession;
    if (!isKanban && !isProject && !current) { throw new Error(t("Conversation no longer exists.")); }
    if (message.type === 'bot-git-folders' || message.type === 'bot-git-repository' || message.type === 'bot-git-review' || message.type === 'bot-git-workspace') {
      if (!gitEnabled || pinnedId || !current || !message.sessionId || current.dependencyBinding || isHostConversation(current.id)
        || typeof message.requestId !== 'string' || !sessionIdPattern.test(message.requestId)) throw new Error(t('Git is unavailable for this conversation.'));
      const reply = { type: message.type + '-result', requestId: message.requestId, projectUri: project.uri, sessionId: current.id };
      if (message.type === 'bot-git-folders') {
        if (!canChooseWorkdir || current.agentOwnerId || current.messages.length || current.activeRunId || current.queuedInputs?.length
          || !Array.isArray(message.ids) || message.ids.length > 8) throw new Error(t('Git is unavailable for this conversation.'));
        // Never probe paths supplied by a webview. Resolve only current host-listed options.
        const ids = new Set(message.ids);
        const folders = conversationWorkspaceOptions().filter(option => ids.has(option.id));
        const statuses = await gitFolderStatuses(folders, page);
        checkPage();
        return [{ ...reply, statuses }];
      }
      if (message.type === 'bot-git-review') {
        const answer = current.messages.find(row => row.role === 'assistant' && row.id === message.messageId);
        if (!answer?.gitReview) throw new Error(t('This comparison is no longer available.'));
        return [{ ...reply, review: answer.gitReview }];
      }
      const selected = !current.messages.length && !current.workdir ? await resolveRegisteredConversationWorkdir(message.workdir) : undefined;
      if (!current.messages.length && !current.workdir && message.workdir !== undefined && !selected) return [reply];
      const directory = gitDirectory(current, selected);
      if (message.type === 'bot-git-workspace') {
        if (!gitWorkspace || !ownership || !page) throw new Error(t('Git is unavailable for this conversation.'));
        const epoch = storageEpoch;
        const readable = () => !closing && !page.aborted && epoch === storageEpoch && storageReady
          && controller.sessions.includes(current) && selections.get(message.clientId) === current.id
          && !isHostConversation(current.id) && gitDirectory(current, selected) === directory;
        if (message.fileId !== undefined) {
          if (!readable() || typeof message.fileId !== 'string' || !sessionIdPattern.test(message.fileId)) throw new Error(t('Git is unavailable for this conversation.'));
          return [{ ...reply, file: await gitWorkspace.file(page, directory, message.fileId) }];
        }
        const valid = () => readable() && !selectAccess(message.clientId, current.id).readOnly && !current.agentOwnerId
          && !controller.sessions.some(session => gitDirectory(session) === directory && (sessionRunning(session)
            || session.queuedInputs?.length || session.messages.some(row => row.pendingInput)));
        const workspace = await gitWorkspace.preview(directory, valid, message.lazy === true ? { page, readable } : undefined);
        return [{ ...reply, workspace }];
      }
      const repository = await gitRepository(directory, message.listBranches !== false).catch(() => undefined);
      return [{ ...reply, repository }];
    }
    if (message.type === 'bot-settings') {
      const selected = () => selections.get(message.clientId) ?? controller.activeId;
      if (!settingsAvailable || !(allowDelivery || allowCredentials) || !ownership || !page || pinnedId || !current || current.origin
        || !message.sessionId || current.id !== selected() || !['variables', 'bindings'].includes(message.collection)) throw new Error(t('Bot settings are unavailable.'));
      if (!['get', 'list'].includes(message.input?.action)) {
        held.push(await ownership.edit(current.id, message.clientId, checkPage));
        checkPage();
        current = controller.sessions.find(session => session.id === selected())!;
        if (!current || current.origin || current.id !== message.sessionId) throw new Error(t('Connection changed.'));
      }
      let store = runtimePersistence.botSettings!(botScope, current.agentOwnerId ?? current.id);
      if (current.agentOwnerId) {
        const owner = controller.sessions.find(session => session.id === current.agentOwnerId);
        if (descriptor.runtime?.botSettingsChildVersion !== 1 || !owner || owner.origin || !store.forChild || !current.agentConversationId) throw new Error(t('Bot settings are unavailable.'));
        store = store.forChild(current.agentConversationId);
      }
      return [{ type: 'bot-settings-result', result: store.manage(message.collection, message.input) }];
    }
    const readOnly = ['ready', 'select', 'new', 'conversation-fork', 'agent-open', 'trace', 'logs', 'export-message', 'usage', 'verify', 'logout'];
    if (ownership && !readOnly.includes(message.type) && !(message.type === 'session-action' && message.action === 'export')) {
      const target = message.type === 'session-action' ? controller.sessions.find(session => session.id === message.id) : current;
      if (target) {
        assertLocalConversation(target.id);
        held.push(await ownership.edit(target.id, message.clientId, checkPage));
        await refreshHistory();
        assertLocalConversation(target.id);
        current = controller.sessions.find(session => session.id === current.id)!;
      }
    }
    const entrypointId = typeof message.entrypointId === 'string' && message.entrypointId ? message.entrypointId : project.defaultEntrypoint;
    if (entrypointId && !project.entrypoints.some(entry => entry.id === entrypointId)) { throw new Error('Unknown entrypoint.'); }
    switch (message.type) {
      case 'ready': await workflowAccess?.refresh(); replies.push(replyState()); break;
      case 'bot-git-switch': {
        // This is a serialized mutation under the same conversation edit lease as send.
        if (!gitEnabled || !ownership || !page || pinnedId || !message.sessionId || !current
          || typeof message.requestId !== 'string' || !sessionIdPattern.test(message.requestId)) {
          throw new Error(t('Git is unavailable for this conversation.'));
        }
        const epoch = storageEpoch;
        const selected = current.workdir ?? await resolveRegisteredConversationWorkdir(message.workdir);
        if (message.workdir !== undefined && !selected) throw new Error(t('Choose a valid folder.'));
        const directory = gitDirectory(current, selected);
        const check = () => {
          checkPage();
          if (closing || !storageReady || epoch !== storageEpoch || !controller.sessions.includes(current)
            || selections.get(message.clientId) !== current.id || !ownership.owns(current.id)
            || selectAccess(message.clientId, current.id).readOnly || current.origin || current.agentOwnerId || current.dependencyBinding
            || current.gitWorktree || current.messages.length || current.activeRunId || current.queuedInputs?.length
            || gitDirectory(current, selected) !== directory
            || controller.sessions.some(session => gitDirectory(session) === directory && (sessionRunning(session)
              || session.queuedInputs?.length || session.messages.some(row => row.pendingInput)))) {
            throw new Error(t('Git is unavailable for this conversation.'));
          }
        };
        check();
        const repository = await switchGitBranch(directory, message.selection, check);
        return [{ type: 'bot-git-switch-result', requestId: message.requestId, projectUri: project.uri, sessionId: current.id, repository }];
      }
      case 'conversation-fork': {
        if (!storageReady || !ownership || !page || pinnedId || !message.sessionId || current.id !== selections.get(message.clientId)
          || typeof message.requestId !== 'string' || !sessionIdPattern.test(message.requestId)) throw new Error(t('Conversation forking is unavailable.'));
        assertLocalConversation(current.id);
        const epoch = storageEpoch;
        const check = () => {
          if (epoch !== storageEpoch) throw new Error(t('Connection changed.'));
        };
        const forkSessionId = await controller.forkConversation(current, message.requestId, check);
        replies.push(replyState(), { type: 'conversation-forked', projectUri: project.uri, sessionId: current.id, requestId: message.requestId, forkSessionId });
        break;
      }
      case 'agent-command': {
        if (!message.command || typeof message.command.requestId !== 'string' || message.command.requestId.length > 256) throw new Error('Invalid agent command.');
        if ((credentialConversationHost || credentialAutomaticHost) && !allowCredentials && message.command.type === 'submit') {
          // An out-of-band steer must not join a running turn admitted by the local credential UI.
          const owner = controller.sessions.find(session => session.id === (current.agentOwnerId ?? current.id));
          if (owner?.activeRunId && owner.agentParameters?.allowBotCredentialInput) throw credentialUnavailable();
        }
        if (message.agentOwner !== undefined && current.agent?.ownerId !== message.agentOwner) {
          // A stopped process can be replaced while the user's explicit Stop
          // is in flight. Permit it only for the very same run and task set.
          const sameTasks = Array.isArray(message.taskIds) && message.taskIds.length > 0
            && message.taskIds.every((id: unknown) => Number.isSafeInteger(id))
            && JSON.stringify([...message.taskIds].sort((a, b) => a - b)) === JSON.stringify(current.agent?.tasks.map(task => task.id).sort((a, b) => a - b));
          if (message.errorScope !== 'stop' || message.command.type !== 'cancel' || !['foreground', 'all'].includes(message.command.scope)
            || !message.runId || message.runId !== current.activeRunId || !sameTasks) throw new Error(t('Task state changed. Refresh the trace and try again.'));
        }
        if (message.errorScope === 'stop' && message.command.type === 'cancel' && message.command.scope === 'all' && message.command.targetId === undefined) {
          if (message.runId !== undefined && current.activeRunId && message.runId !== current.activeRunId) throw new Error(t('Task state changed. Refresh the trace and try again.'));
          await controller.stop(current, message.command.requestId);
          replies.push(replyState(), { type: 'stopped', projectUri: project.uri, sessionId: current.id, requestId: message.command.requestId });
          break;
        }
        const receipt = await controller.agentCommand(current.id, message.command);
        const fork = receipt.forkId === undefined ? undefined : controller.sessions.find(entry => entry.agentOwnerId === (current.agentOwnerId ?? current.id) && entry.agentConversationId === receipt.forkId
          || entry.forkSource?.agentOwnerId === (current.agentOwnerId ?? current.id) && entry.forkSource.agentConversationId === receipt.forkId);
        replies.push(replyState(), { type: 'agent-receipt', receipt, projectUri: project.uri, sessionId: current.id, requestId: message.command.requestId, forkSessionId: fork?.id });
        break;
      }
      case 'agent-open': {
        assertLocalConversation(current.id);
        if (!Number.isSafeInteger(message.conversationId)) throw new Error('Invalid agent conversation.');
        if (message.agentOwner !== undefined && current.agent?.ownerId !== message.agentOwner) throw new Error(t('Task state changed. Refresh the trace and try again.'));
        const sessionId = await controller.openAgentConversation(current.id, message.conversationId);
        replies.push(replyState(), { type: 'agent-opened', sessionId, sourceSessionId: current.id, projectUri: project.uri, requestId: message.requestId }); break;
      }
      case 'resolve': {
        try {
          const parameters = projectParameters(project, entrypointId);
          const supplied = message.params ?? {};
          if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied) || Object.values(supplied).some(value => typeof value !== 'string' && !(Array.isArray(value) && value.every(entry => typeof entry === 'string')))) { throw new Error('Invalid parameters.'); }
          const values: ParamValues = Object.fromEntries(parameters.fields.filter(field => supplied[field.name] !== undefined).map(field => [field.name, supplied[field.name]]));
          if (!parameters.fields.some(field => field.name === 'contextWindow') && typeof supplied.contextWindow === 'string') {
            const context = modelContextWindowState(parameters.fields, { ...values, contextWindow: supplied.contextWindow });
            if (context.explicitWindow !== undefined) values.contextWindow = String(context.explicitWindow);
          }
          const stateKey = `${current.id}:${entrypointId ?? ''}`;
          const epoch = (parameterEpochs.get(stateKey) ?? 0) + 1;
          parameterEpochs.set(stateKey, epoch);
          const revision = authRevision;
          const configurationRevision = parameterRevision;
          const parameterRevisions = JSON.stringify(current.parameterRevisions?.[entrypointId ?? ''] ?? {});
          const states = parameterStates.get(stateKey) ?? {};
          const trigger = message.trigger?.kind === 'param' && parameters.fields.some(field => field.name === message.trigger.paramName)
            ? { kind: 'param' as const, paramName: message.trigger.paramName as string } : { kind: message.trigger?.kind === 'input' ? 'input' as const : 'init' as const };
          const result = parameters.paramResolver?.enabled ? await runtime.resolveParams(project, { draftText: String(message.draftText ?? '').slice(0, 20_000), args: projectParamArgs(parameters.fields, values, states), inputMode: 'form', trigger }, entrypointId) : { params: {} };
          const latest = controller.sessions.find(session => session.id === current.id);
          if (pinnedId && (page?.aborted || selections.get(message.clientId) !== pinnedId)) {
            return [{ type: 'params', projectUri: project.uri, sessionId: current.id, requestId: message.requestId, stale: true }];
          }
          if (revision !== authRevision || configurationRevision !== parameterRevision || !latest || parameterRevisions !== JSON.stringify(latest.parameterRevisions?.[entrypointId ?? ''] ?? {})) {
            replies.push(replyState(), { type: 'params', projectUri: project.uri, sessionId: current.id, requestId: message.requestId, stale: true });
            break;
          }
          // Reply to every page; only the newest request may persist shared parameters.
          if (parameterEpochs.get(stateKey) === epoch) {
            const nextStates = mergeProjectParamStates(states, result.params);
            if (project.projectType === 'bot') { validateConversationCommandStates(parameters.fields, nextStates, project.conversation?.commands); }
            for (const [name, patch] of Object.entries(result.params ?? {})) {
              if (patch.value === null) { delete values[name]; } else if (patch.value !== undefined) { values[name] = patch.value; }
            }
            parameterStates.set(stateKey, nextStates);
            (latest.parameterValues ??= {})[entrypointId ?? ''] = values;
            await controller.persist();
          }
          replies.push({ type: 'params', projectUri: project.uri, sessionId: current.id, requestId: message.requestId, params: result.params });
        } catch (error) { replies.push({ type: 'params', projectUri: project.uri, sessionId: current.id, requestId: message.requestId, error: String((error as Error).message) }); }
        break;
      }
      case 'command': case 'send': {
        const command = message.type === 'command' ? project.conversation?.commands?.find(entry => entry.command === message.command) : undefined;
        if (message.type === 'command') {
          if (project.projectType !== 'bot' || !command) { throw new Error(t("Unknown conversation command.")); }
          const queueable = project.conversation?.inputQueue?.enabled && compactionCommand(command);
          if (current.messages.some(answer => answer.pendingInput) || current.draft?.editingQueueId || message.editingQueueId
            || (message.mode !== undefined && message.mode !== 'followUp')
            || !queueable && (sessionRunning(current) || current.queuedInputs?.length)) { throw new Error(t("The current session is running.")); }
          if (command.action.kind === 'export') {
            const name = `conversation-${current.id}.json`;
            const count = current.messages.length + 2;
            await controller.recordCommand(command.command, t("Conversation export ready: {0} ({1} messages).", name, count), current);
            replies.push({ type: 'download', name, content: await exportSession(current) },
              { type: 'command-executed', command: command.command, sessionId: current.id });
            break;
          }
        }
        const text = command?.action.kind === 'prompt' ? command.action.text : message.text;
        if (typeof text !== 'string' || text.length > 100_000) { throw new Error('Invalid message text.'); }
        const params = message.params as ParamValues;
        if (!params || typeof params !== 'object' || Array.isArray(params) || Object.values(params).some(value => typeof value !== 'string' && !(Array.isArray(value) && value.every(entry => typeof entry === 'string')))) { throw new Error('Invalid parameters.'); }
        const parameters = projectParameters(project, entrypointId);
        if (!parameters.fields.some(field => field.name === 'contextWindow') && params.contextWindow !== undefined) {
          const context = modelContextWindowState(parameters.fields, params);
          if (context.explicitWindow !== undefined) params.contextWindow = String(context.explicitWindow);
          else delete params.contextWindow;
        }
        const stateKey = `${current.id}:${entrypointId ?? ''}`;
        parameterEpochs.set(stateKey, (parameterEpochs.get(stateKey) ?? 0) + 1);
        const revision = authRevision;
        const configurationRevision = parameterRevision;
        const resolved = parameters.paramResolver?.enabled ? await runtime.resolveParams(project, { draftText: text, args: projectParamArgs(parameters.fields, params), inputMode: 'form', trigger: { kind: 'init' } }, entrypointId) : { params: {} };
        if (revision !== authRevision) { throw new Error('Workflow login changed. Send the message again.'); }
        if (configurationRevision !== parameterRevision) { throw new Error(t('Project configuration changed. Send the message again.')); }
        const states = mergeProjectParamStates(parameterStates.get(stateKey) ?? {}, resolved.params);
        if (project.projectType === 'bot') { validateConversationCommandStates(parameters.fields, states, project.conversation?.commands); }
        for (const [name, patch] of Object.entries(resolved.params ?? {})) {
          if (patch.value === null) { delete params[name]; } else if (patch.value !== undefined) { params[name] = patch.value; }
        }
        if (!parameters.fields.some(field => field.name === 'contextWindow') && params.contextWindow !== undefined) {
          const context = modelContextWindowState(parameters.fields, params);
          if (context.explicitWindow !== undefined) params.contextWindow = String(context.explicitWindow);
          else delete params.contextWindow;
        }
        validateProjectValues(parameters.fields, params, states);
        const attachments = command ? [] : await readAttachments(message.attachments ?? [], current.id);
        if (revision !== authRevision) { throw new Error('Workflow login changed. Send the message again.'); }
        if (configurationRevision !== parameterRevision) { throw new Error(t('Project configuration changed. Send the message again.')); }
        parameterStates.set(stateKey, states);
        (current.parameterValues ??= {})[entrypointId ?? ''] = { ...params };
        if (message.mode !== undefined && !['steer', 'followUp', 'reject'].includes(message.mode)) throw new Error('Invalid input mode.');
        if (message.requestId !== undefined && (typeof message.requestId !== 'string' || !sessionIdPattern.test(message.requestId))) throw new Error('Invalid input identity.');
        if (message.editingQueueId !== undefined && typeof message.editingQueueId !== 'string') throw new Error('Invalid queued input identity.');
        const references = command ? [] : pathReferences(message.references);
        const hadMessages = current.messages.length > 0;
        const hadWorkdir = current.workdir;
        const gitStart = message.gitStart;
        if (gitStart !== undefined && current.gitWorktree && current.messages.some(row => row.input?.requestId === message.requestId && !!message.requestId)) {
          return [replyState(), { type: 'sent', projectUri: project.uri, sessionId: current.id, requestId: message.requestId }];
        }
        if (gitStart !== undefined && (!gitEnabled || pinnedId || current.dependencyBinding || current.agentOwnerId
          || !message.sessionId || current.origin || current.messages.length || current.activeRunId || current.workdir || current.queuedInputs?.length
          || !(text.trim() || attachments.length || references.length) || !sessionIdPattern.test(message.requestId))) {
          throw new Error(t('Start a new conversation to choose a Git worktree.'));
        }
        const workdir = current.workdir ?? (current.messages.length ? undefined : gitStart !== undefined
          ? await resolveRegisteredConversationWorkdir(message.workdir) : await resolveConversationWorkdir(message.workdir));
        const configurationSelection=await configurations.selection();
        if(revision!==authRevision)throw new Error('Workflow login changed. Send the message again.');
        let executionDirectory = workdir;
        if (gitStart !== undefined) {
          if (message.workdir !== undefined && !workdir) throw new Error(t('Choose a valid folder.'));
          const storage = path.join(storageDir, 'git-worktrees', project.id);
          if (options.dataDir) await mkdir(storage, { recursive: true, mode: 0o700 });
          else prepareLocalDirectory(storage);
          checkPage();
          const source = gitDirectory(current, workdir);
          const epoch = storageEpoch;
          const checkout = await createGitWorktree(source, storage, gitStart, () => {
            checkPage();
            if (closing || epoch !== storageEpoch || revision !== authRevision || configurationRevision !== parameterRevision
              || !controller.sessions.includes(current) || current.messages.length || current.activeRunId || current.workdir || !ownership?.owns(current.id)) {
              throw new Error(t('Connection changed.'));
            }
          });
          current.gitWorktree = { id: checkout.id, source, baseRef: checkout.baseRef, baseCommit: checkout.baseCommit };
          current.workdir = executionDirectory = checkout.workdir;
        }
        await controller.send({ text, params, states, entrypointId, attachments, configurationSelection, ...(executionDirectory && { workdir: executionDirectory }), ...(allowDelivery && { allowBotArtifactPublish: true }),
          ...(allowCredentials && credentialInput && { allowBotCredentialInput: true }), ...(references.length ? { references } : {}) }, current, !!command || message.preserveDraft === true, message.requestId, message.mode, message.editingQueueId);
        if (canChooseWorkdir && !hadMessages && !hadWorkdir && !options.remoteViewer && !folderBot?.background && !pinnedId) {
          if (workdir) await updateRememberedWorkdir(workdir);
          else if (rememberedWorkdir !== null && (rememberedWorkdir !== undefined || resolvedRememberedWorkdir !== undefined)) await updateRememberedWorkdir(null);
        }
        replies.push(replyState(), { type: command ? 'command-executed' : 'sent', ...(command ? { command: command.command } : {}), projectUri: project.uri, sessionId: current.id, requestId: message.requestId }); break;
      }
      case 'stop': {
        if (message.runId !== undefined && current.activeRunId !== message.runId) throw new Error(t('Task state changed. Refresh the trace and try again.'));
        await controller.stop(current);
        replies.push(replyState(), { type: 'stopped', projectUri: project.uri, sessionId: current.id, requestId: message.requestId });
        break;
      }
      case 'new': {
        if (!isHostConversation(current.id) && (!ownership || !message.clientId || !selectAccess(message.clientId, current.id).readOnly)) {
          const release = await ownership?.edit(current.id, message.clientId, checkPage).catch(error => {
            if (error.code !== 'CONVERSATION_OWNED_ELSEWHERE') throw error;
          });
          if (release) held.push(release);
          if (!ownership || release) await controller.updateDraft(current.id, String(message.text ?? ''), await readAttachments(message.attachments ?? [], current.id), undefined, pathReferences(message.references));
        }
        checkPage();
        await controller.create(true);
        if (message.clientId && !page?.aborted) rememberSelection(message.clientId, controller.activeId);
        break;
      }
      case 'select':
        await controller.select(String(message.id));
        if (message.clientId && !page?.aborted) rememberSelection(message.clientId, controller.activeId);
        break;
      case 'draft': await controller.updateDraft(current.id, String(message.text ?? ''), await readAttachments(message.attachments ?? [], current.id), undefined, pathReferences(message.references)); break;
      case 'retry': await controller.retry(String(message.messageId), current, allowDelivery ? true : undefined, allowCredentials && credentialInput ? true : undefined); break;
      case 'resume': await controller.resume(String(message.messageId), String(message.requestId), message.values ?? {}, current); break;
      case 'bot-credential-input': {
        if (!allowCredentials || !credentialInput || !credentialHost || !conversationController || !current ||
          typeof message.messageId !== 'string' || message.messageId.length > 300 || typeof message.requestId !== 'string' || message.requestId.length > 300 ||
          Object.keys(message).some(key => !['type', 'messageId', 'requestId', 'projectUri', 'sessionId', 'clientId', 'applicationId'].includes(key))) throw credentialUnavailable();
        await conversationController.captureCredential(message.messageId, message.requestId, (entryId, action, signal) => {
          if (action.action === 'use' && !credentialUse || action.action === 'capture' && action.slot.kind === 'structured' && !options.host?.localBotCredentialStructured) throw credentialUnavailable();
          return credentialHost(entryId, action, signal);
        }, current); break;
      }
      case 'bot-credentials-manage': {
        if (!allowCredentials || !credentialHost || !current || current.origin ||
          Object.keys(message).some(key => !['type', 'projectUri', 'sessionId', 'clientId', 'applicationId'].includes(key))) throw credentialUnavailable();
        await credentialHost(project.entryId, { action: 'manage' }, credentialLifetime.signal); break;
      }
      case 'tool-policy': {
        const tools = projectParameters(project, entrypointId).tools ?? [];
        current.toolPermissionPolicies = Object.fromEntries(tools.map(tool => [tool.name, { enabled: typeof message.policies?.[tool.name]?.enabled === 'boolean' ? message.policies[tool.name].enabled : tool.enabled, autoApprove: typeof message.policies?.[tool.name]?.autoApprove === 'boolean' ? message.policies[tool.name].autoApprove : tool.autoApprove }]));
        await controller.persist(); broadcast(); break;
      }
      case 'queue-edit': await controller.editQueued(String(message.id), current); break;
      case 'queue-remove':
      case 'queue-promote': {
        if (message.requestId !== undefined && (typeof message.requestId !== 'string' || !sessionIdPattern.test(message.requestId))) throw new Error('Invalid queue action identity.');
        if (message.type === 'queue-remove') await controller.removeQueued(String(message.id), current, message.requestId);
        else await controller.promoteQueued(String(message.id), current, message.requestId);
        replies.push(replyState(), { type: 'queue-updated', projectUri: project.uri, sessionId: current.id, requestId: message.requestId, id: message.id });
        break;
      }
      case 'queue-cancel-edit': await controller.cancelQueueEdit(current); break;
      case 'queue-run': await controller.runQueued(current); break;
      case 'queue-reorder': if (Array.isArray(message.ids) && message.ids.every((id: unknown) => typeof id === 'string')) { await controller.reorderQueued(message.ids, current); } break;
      case 'session-action': {
        const session = controller.sessions.find(entry => entry.id === message.id);
        if (!session) { throw new Error('Conversation no longer exists.'); }
        if (message.action === 'rename') { await controller.rename(session.id, String(message.title ?? '')); }
        else if (message.action === 'pin') {
          if (typeof message.pinned !== 'boolean') throw new Error(t('Invalid pin request.'));
          await controller.setPinned(session.id, message.pinned);
        }
        else if (message.action === 'delete') {
          const previous = controller.sessions.map(session => session.id);
          await controller.remove(session.id);
          await Promise.all(previous.filter(id => !controller.sessions.some(session => session.id === id)).map(id => rm(path.join(storageDir, key, 'conversation-imports', path.basename(id)), { recursive: true, force: true })));
          if (rememberedWorkdir === undefined) void syncRememberedWorkdir(true);
        }
        else if (message.action === 'export') { replies.push({ type: 'download', name: `conversation-${session.id}.json`, content: await exportSession(session) }); }
        else { throw new Error(t('Invalid conversation action.')); }
        break;
      }
      case 'resolve-paths':
      case 'import-drop': {
        const references = message.type === 'resolve-paths' ? await resolveDroppedPaths(message.paths)
          : await importDroppedEntries(activityDirectory, message.entries);
        replies.push({ type: 'path-references', projectUri: project.uri, sessionId: current.id, requestId: message.requestId, references });
        break;
      }
      case 'upload': {
        if (!Array.isArray(message.files) || message.files.length > 32 || message.files.some((file: Message) => typeof file?.name !== 'string' || typeof file.data !== 'string' || file.path !== undefined)) { throw new Error('Invalid upload.'); }
        const files = await runtime.uploadFiles(project, current.id, message.files);
        replies.push({ type: 'attachments', projectUri: project.uri, sessionId: current.id, paramName: message.paramName, messageId: message.messageId, requestId: message.requestId, files: files.map(publicFile) }); break;
      }
      case 'trace': case 'logs': case 'export-message': {
        const answer = current.messages.find(entry => entry.id === message.messageId);
        if (!answer) { throw new Error('Message no longer exists.'); }
        if (message.type === 'export-message') {
          // Durable replies can have display IDs such as session:1:<requestId>.
          const filenameId = answer.id?.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 200) || 'reply';
          replies.push(
            { type: 'download', name: `run-${filenameId}.json`, content: exportData({ ...withoutModelRequest(answer), events: conversationHistory ? await conversationHistory.events(current, answer) : answer.events }) },
            { type: 'exported', sessionId: current.id, messageId: answer.id },
          );
        }
        else { replies.push({ type: 'preview', title: message.type === 'logs' ? t("Run logs") : t("Trace"), content: message.type === 'logs' ? answer.report?.logs ?? '' : { report: answer.report, events: conversationHistory ? await conversationHistory.events(current, answer) : answer.events, items: answer.items } }); }
        break;
      }
      case 'usage': {
        const revision = authRevision;
        if (!aiConnection) { throw new Error(t('System AI is unavailable.')); }
        const response = await fetch(`${aiConnection.serverUrl}/api/ai/usage`, { headers: { Authorization: `Bearer ${aiConnection.accessToken}` }, signal: AbortSignal.timeout(15_000), redirect: 'error' }); const result = await response.json();
        if (revision !== authRevision) { throw new Error(t("Account changed. Refresh usage.")); }
        if (!response.ok || result.errCode !== 0) { throw new Error(result.errMessage || 'Cannot load usage.'); }
        replies.push({ type: 'usage', requestId: message.requestId, sessionId: current?.id, usage: result.data }); break;
      }
      case 'verify': await refreshAuth(true); break;
      case 'logout': {
        if (hostManaged || !projectOnline) { throw new Error(t("Manage this account through Studio.")); }
        signedOut = true; browserLogin.cancel(); if (process.env.STEAMHARNESS_SERVER_ADMIN_KEY === undefined) { await signOutCliAccount(); } await refreshAuth(true); break;
      }
      default: throw new Error(`Unsupported action: ${message.type}`);
    }
    return replies;
    } finally { for (const release of held) release(); }
  };
  let mutations = Promise.resolve();
  const pendingMessages = new Set<Promise<void>>();
  const server = createServer((request, response) => {
    void (async () => {
      response.setHeader('X-Content-Type-Options', 'nosniff'); response.setHeader('Referrer-Policy', 'no-referrer');
      const host = new URL(`http://${request.headers.host ?? ''}`);
      // SSH forwards TCP without rewriting the browser's loopback Host header.
      const forwarded = !!options.host && ['127.0.0.1', 'localhost', '[::1]'].includes(host.hostname) && !host.username && !host.password && host.pathname === '/' && !host.search && !host.hash;
      const url = new URL(request.url ?? '/', origin);
      if (options.host && options.mount && studioPreviewMount(request) && url.pathname.startsWith('/studio-app/')) {
        const hosted = kanbanController?.hostedPreview;
        const pathname = url.pathname.slice('/studio-app'.length);
        if (!hosted || !pathname.startsWith(`/${kanbanController!.preview.nonce}/`)) { response.writeHead(404).end(); return; }
        request.url = pathname + url.search;
        return hosted.handle(request, response, origin, `${options.mount.basePath}/studio-app`);
      }
      const resourceAsset = url.pathname.startsWith('/kanban/') || url.pathname.startsWith('/resource-assets/');
      const sandboxAsset = resourceAsset && ['GET', 'HEAD'].includes(request.method ?? '') && request.headers.origin === 'null';
      if (request.headers.host !== new URL(origin).host && !forwarded || request.headers.origin && request.headers.origin !== (forwarded ? host.origin : origin) && !sandboxAsset) { json(response, 403, { message: 'Invalid request origin.' }); return; }
      if (request.method === 'GET' && url.searchParams.has('auth_state')
        && (url.pathname !== '/' || !browserLogin.matchesReturn(url.searchParams.get('auth_state')!, signInReturnUrl()))) {
        json(response, 400, { message: 'Invalid sign-in return.' }); return;
      }
      if (resourceAsset && ['GET', 'HEAD'].includes(request.method ?? '')) {
        const ticket = /^\/kanban\/([^/]+)\/\.(bot|workflow|preview)\/([a-f0-9-]{36})$/.exec(url.pathname);
        if (ticket) {
          const html = request.method === 'GET' && request.headers['sec-fetch-dest'] === 'iframe' && ticket[1] === kanbanController?.preview.nonce
            ? ticket[2]==='preview' ? entryBoards.redeem(ticket[3]!,ticket[1]!) ? await previewDocument() : undefined
              : await (ticket[2] === 'workflow' ? kanbanController.workflowDocument(ticket[3]!) : kanbanController.botDocument(ticket[3]!)) : undefined;
          if (!html) { response.writeHead(404); response.end(); return; }
          const nonce = randomBytes(24).toString('base64url');
          response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy': `sandbox allow-scripts; default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; font-src data:; img-src data: blob:; frame-src ${forwarded ? host.origin : origin}/; base-uri 'none'; form-action 'none'` });
          response.end(html.replaceAll('__STEAMHARNESS_KANBAN_NONCE__', nonce)); return;
        }
        const asset = await kanbanController?.preview.asset(url)
          ?? (kanbanController && await options.mount?.boards?.asset(kanbanController, url, request.method === 'GET' && request.headers['sec-fetch-dest'] === 'iframe'))
          ?? await entryBoards.asset(url,request.method==='GET' && request.headers['sec-fetch-dest']==='iframe')
          ?? await resources.asset(url);
        if (!asset) { json(response, 404, { message: 'Kanban asset not found.' }); return; }
        response.writeHead(200, asset.headers); response.end(request.method === 'HEAD' ? undefined : asset.content); return;
      }
      if (url.pathname === '/api/session' && request.method === 'POST') {
        if (!authMatches(String(request.headers.authorization ?? '').replace(/^Bearer /, ''))) { json(response, 401, { message: 'Invalid session.' }); return; }
        response.setHeader('Set-Cookie', `${cookie}=${capability}; HttpOnly; SameSite=Strict; Path=/`); json(response, 200, { ok: true }); return;
      }
      if (url.pathname.startsWith('/api/')) {
        if (request.headers['sec-fetch-site'] === 'cross-site') { json(response, 403, { message: 'Invalid request origin.' }); return; }
        const value = String(request.headers.cookie ?? '').split(';').map(value => value.trim()).find(value => value.startsWith(`${cookie}=`))?.slice(cookie.length + 1) ?? '';
        const bearer = String(request.headers.authorization ?? '').replace(/^Bearer /, '');
        if (url.pathname === '/api/host-workflow-schedule') {
          // Do not accept the normal Web session capability on the private desktop route.
          if (!schedule || !scheduleKey || request.method !== 'POST' || forwarded && host.host !== new URL(origin).host
            || studioPreviewMount(request) || request.headers.origin || request.headers['sec-fetch-site']
            || bearer.length !== scheduleKey.length || !/^[a-f0-9]{64}$/u.test(bearer)
            || !timingSafeEqual(Buffer.from(bearer), Buffer.from(scheduleKey))) { json(response, 404, { code: 'WORKFLOW_SCHEDULE_UNAVAILABLE' }); return; }
          const body = await readBody(request, 32_768);
          const result = await (workflowAccess ? workflowAccess.run('schedule', () => schedule(body)) : schedule(body));
          json(response, 200, result.status === 'view' ? { ...result, viewUrl: `${origin}${options.mount?.basePath ?? ''}/#session=${capability}` } : result); return;
        }
        const readSession = request.method === 'GET' && (url.pathname === '/api/events' || url.pathname.startsWith('/api/file/')) ? url.searchParams.get('session') ?? '' : '';
        if (!authMatches(value) && !authMatches(bearer) && !authMatches(readSession)) { json(response, 401, { message: 'Open the URL printed by steamharness web.' }); return; }
        if (url.pathname === '/api/session' && request.method === 'GET') { json(response, 200, { connected: true }); return; }
        if (url.pathname === '/api/conversation-image' && request.method === 'POST') {
          if (!options.remoteViewer && !folderBot?.background && !studioPreviewMount(request) && project.projectType === 'bot') {
            try {
              const { sessionId, messageId, path: target } = await readBody(request, 24 * 1024);
              const session = conversationController?.sessions.find(item => !item.origin && item.id === sessionId);
              const message = session?.messages.find(item => item.id === messageId && item.role === 'assistant');
              if (message && typeof messageId === 'string' && typeof target === 'string' && target.length <= 4096) {
                const image = await readConversationImage(message, target, { projectDir, storageDir, projectData: localProjectDirectory(storageDir, project.id),
                  workdir: session?.workdir ?? folderBot?.directory ?? project.assistant?.workdir ?? options.workdir, files: runtimePersistence.botFiles?.(botScope) });
                if (image) {
                  response.writeHead(200, { 'Content-Type': image.mime, 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; sandbox" });
                  response.end(image.bytes); return;
                }
              }
            } catch { /* Do not reveal whether a path exists or expose a filesystem error. */ }
          }
          json(response, 404, { code: 'CONVERSATION_IMAGE_UNAVAILABLE' }); return;
        }
        if (url.pathname === '/api/host-remote-workbench' && request.method === 'GET') {
          if (!options.remoteViewer || request.headers.origin || request.headers['sec-fetch-site'] || !authMatches(bearer)) {
            json(response, 404, {}); return;
          }
          await refreshHistory();
          await workflowAccess?.refresh();
          if (!isKanban && !storageReady) { json(response, 503, {}); return; }
          const tasks = remoteWorkbenchTasks(conversationController?.sessions ?? [], projectController?.runs);
          json(response, 200, publicState({ tasks })); return;
        }
        if (url.pathname === '/api/host-remote-turn' && request.method === 'POST') {
          if (!options.remoteViewer || request.headers.origin || !authMatches(bearer)
            || !entryConversations || !controller || !storageReady) { json(response, 404, { message: 'Remote Bot unavailable.' }); return; }
          const input = await readBody(request);
          if (!['submit', 'turn', 'stop', 'credential', 'resolve'].includes(input.action)) { json(response, 400, { message: 'Invalid remote Bot operation.' }); return; }
          const id = input.conversationId;
          const run = input.requestId;
          if (typeof id !== 'string' || typeof run !== 'string') { json(response, 400, { message: 'Invalid remote turn.' }); return; }
          const allowed = !!remoteCredentialHost && backgroundCredentialMode === 'capture-and-use';
          if (input.action === 'submit' && allowed) backgroundCredentialTurns.set(id, run);
          const credentials = allowed && backgroundCredentialTurns.get(id) === run && {
            available: 'capture-and-use' as const, authorized: true,
            host: ((entryId, action, signal) => remoteCredentialHost(entryId, action,
              signal ? AbortSignal.any([signal, credentialLifetime.signal]) : credentialLifetime.signal)) satisfies BotCredentialHost,
          };
          const remoteResult = await (async () => {
            if (!Array.isArray(input.images) || !input.images.length) return hostConversation(controller, entryConversations, runtime, project, input, true, credentials || undefined);
            if (input.action !== 'submit' || input.images.length > 8) throw new Error('Invalid remote Bot attachments.');
            const scratch = await mkdtemp(path.join(tmpdir(), 'steamharness-remote-im-'));
            try {
              const attachments = [];
              let remaining = 8 * 1024 * 1024;
              for (const { key, mimeType, data } of input.images) {
                if (typeof key !== 'string' || !/^[a-f0-9]{24}$/u.test(key) || !/^image\/(png|jpeg|gif|webp)$/u.test(mimeType) || typeof data !== 'string') throw new Error('Invalid remote Bot attachments.');
                const bytes = Buffer.from(data, 'base64');
                remaining -= bytes.length;
                if (!bytes.length || remaining < 0) throw new Error('Invalid remote Bot attachment size.');
                const filename = path.join(scratch, key);
                await writeFile(filename, bytes, { flag: 'wx', mode: 0o600 });
                attachments.push({ key, mimeType, path: filename });
              }
              return await hostConversation(controller, entryConversations, runtime, project, { ...input, images: attachments }, true, credentials || undefined);
            } finally { await rm(scratch, { recursive: true, force: true }); }
          })();
          if (input.action === 'stop' || input.action === 'turn' && ['success', 'failed', 'aborted', 'cancelled', 'timed_out', 'paused'].includes(String((remoteResult as {status?: string})?.status))) {
            if (backgroundCredentialTurns.get(id) === run) backgroundCredentialTurns.delete(id);
          }
          json(response, 200, { errCode: 0, data: redactProjectData(remoteResult, [...sensitiveTokens]) });
          return;
        }
        if (url.pathname === '/api/project-runtime-dependencies' && request.method === 'GET') {
          // Read the current project's metadata only. Reopening the details checks the files again.
          const pending = runtimeDependencies ??= readProjectRuntimeDependencies(projectDir, undefined, async () => readInstalledProjectCoreVersion()).finally(() => { runtimeDependencies = undefined; });
          const dependencies = await pending;
          json(response, 200, publicState({ dependencies })); return;
        }
        if (url.pathname === '/api/bot-memory') {
          if (!memoryStore?.manage || studioPreviewMount(request) || host.host !== new URL(origin).host) { json(response, 404, { code: 'BOT_MEMORY_UNAVAILABLE' }); return; }
          if (request.method !== 'POST') { json(response, 405, { code: 'METHOD_NOT_ALLOWED' }); return; }
          let input: Message;
          try { input = await readBody(request, 96 * 1024); }
          catch { json(response, 400, { code: 'BOT_MEMORY_INVALID_INPUT' }); return; }
          try {
            const { projectPath, ...fields } = input;
            if (projectPath !== undefined && (!memoryDirectories || typeof projectPath !== 'string')) throw botMemoryDirectoryError();
            const value = memoryDirectories ? await memoryDirectories.withStore(botScope, projectPath ?? memoryDirectories.primary,
              store => store.manage!(fields, { actor: 'user' })) : await memoryStore.manage(fields, { actor: 'user' });
            if (input.action === 'history' && Array.isArray(value.changes)) {
              await refreshHistory();
              const ids = new Set(controller.sessions.filter(session => !session.origin).map(session => session.id));
              value.changes = value.changes.map(change => ({ ...change, sourceAvailable: ids.has(change.source?.conversationId) }));
            }
            json(response, 200, value);
          } catch (error) {
            const code = (error as { code?: string }).code;
            if (code === 'BOT_MEMORY_INVALID_INPUT' || code === 'BOT_MEMORY_DIRECTORY_UNAVAILABLE') json(response, 400, { code });
            else if (code === 'BOT_MEMORY_NOT_FOUND') json(response, 404, { code });
            else if (['BOT_MEMORY_REVISION_CONFLICT', 'BOT_MEMORY_ALREADY_EXISTS', 'BOT_MEMORY_REFERENCED', 'BOT_MEMORY_UNDO_UNAVAILABLE', 'BOT_MEMORY_STORAGE_BUSY',
              'BOT_MEMORY_RELATION_ALREADY_EXISTS', 'BOT_MEMORY_RELATION_NOT_FOUND'].includes(code ?? '')) json(response, 409, { code });
            else json(response, 500, { code: 'BOT_MEMORY_UNAVAILABLE' });
          }
          return;
        }
        if (url.pathname === '/api/bot-artifacts' || url.pathname.startsWith('/api/bot-artifacts/')) {
          const allowed = artifactStore && !studioPreviewMount(request) && host.host === new URL(origin).host;
          try {
            if (allowed && request.method === 'GET' && !url.pathname.endsWith('/content')) await refreshHistory();
            // Host/IM conversations are intentionally not a source in this view.
            respondToBotArtifacts(request, response, url, allowed ? artifactStore : undefined, json,
              artifact => controller.sessions.some(session => session.id === artifact.source.conversationId && !session.origin));
          } catch { if (!response.headersSent) json(response, 500, { code: 'BOT_ARTIFACTS_UNAVAILABLE' }); }
          return;
        }
        if (url.pathname === '/api/resource-state' && request.method === 'GET') { json(response, 200, { type: 'state', project: { id: project.id, entryId: project.entryId }, authenticationRevision: authRevision, resourceRevision: resources.revision }); return; }
        if (conversationPages && url.pathname === '/api/conversation-page' && request.method === 'POST') {
          const { clientId, action } = await readBody(request, 1024);
          if (typeof clientId !== 'string' || !sessionIdPattern.test(clientId) || !['heartbeat', 'leave'].includes(action)) {
            json(response, 400, { message: 'Invalid conversation page.' }); return;
          }
          if (action === 'heartbeat') conversationPages.heartbeat(clientId);
          else leavePage(clientId);
          response.writeHead(204).end(); return;
        }
        if (url.pathname === '/api/events' && request.method === 'GET') {
          const clientId = url.searchParams.get('clientId') ?? '';
          const tracked = conversationPages && sessionIdPattern.test(clientId);
          const page = tracked ? openPage(clientId, url.searchParams.get('conversationPage') === '1' ? url.searchParams.get('previousClientId') : undefined) : undefined;
          if (tracked && !page) { response.writeHead(204).end(); return; }
          if (signInHandoff && signInHandoff.ticket === url.searchParams.get('returnTicket')
            && clientId !== signInHandoff.previousClientId && sessionIdPattern.test(clientId)) {
            const { state, previousClientId, selectedId } = signInHandoff;
            signInHandoff = undefined;
            if (browserLogin.matchesReturn(state, signInReturnUrl())) {
              ownership?.handoff(previousClientId, clientId);
              if (conversationPages) conversationPages.leave(previousClientId);
              else for (const client of clients) {
                if (clientIds.get(client) === previousClientId) { clients.delete(client); client.end(); }
              }
              if (selectedId) rememberSelection(clientId, selectedId);
            }
          }
          await refreshHistory();
          await workflowAccess?.refresh();
          if (response.destroyed || response.socket?.destroyed) return;
          if (page?.aborted) { response.writeHead(204).end(); return; }
          if (closing) { json(response, 503, { message: t('The project is already reloading. Try again shortly.') }); return; }
          if (tracked) conversationPages.touch(clientId, url.searchParams.get('conversationPage') === '1' ? 'heartbeat' : 'socket');
          const disconnectKanban = kanbanController?.methods.connect(clientId);
          clientIds.set(response, clientId);
          if (url.searchParams.get('incremental') === '1') incrementalClients.add(response);
          const heartbeat = setInterval(() => { if (!blockedClients.has(response)) writeFrame(response, 'event: heartbeat\ndata: {}\n\n'); }, 20_000);
          response.once('close', () => {
            clearInterval(heartbeat); clients.delete(response); blockedClients.delete(response); pendingStates.delete(response); disconnectKanban?.();
            if (clientId && ![...clients].some(client => clientIds.get(client) === clientId)) {
              if (page) conversationPages?.disconnect(clientId, page);
              else { ownership?.disconnect(clientId, broadcast); kanbanController?.disconnectClient(clientId); }
            }
          });
          clients.add(response); response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }); writeState(response); return;
        }
        if (url.pathname === '/api/message' && request.method === 'POST') {
          const message = await readBody(request);
          if (response.destroyed || response.socket?.destroyed) return;
          if (closing) { json(response, 503, { message: t('The project is already reloading. Try again shortly.') }); return; }
          const tracked = conversationPages && typeof message.clientId === 'string' && sessionIdPattern.test(message.clientId);
          const page = tracked ? openPage(message.clientId, message.type === 'ready' ? message.previousClientId : undefined) : undefined;
          if (tracked && !page) { json(response, 409, { message: t('Connection changed.') }); return; }
          if (message.type === 'project-reload') {
            json(response, 200, { messages: await handleMessage(message, false, false, page) }); return;
          }
          let messages: Message[] = [];
          const mount = studioPreviewMount(request), sameHost = host.host === new URL(origin).host;
          const local = !mount && sameHost;
          const proof = request.headers['x-steamharness-preview-credential'];
          const credentialAccess = previewCredentialKey ? sameHost && !!mount && typeof proof === 'string' && /^[a-f\d]{64}$/.test(proof)
            && timingSafeEqual(Buffer.from(proof), previewCredentialKey) : local;
          const operation = () => handleMessage(message, local && (!!artifactStore || message.type === 'bot-settings' && localBot), (credentialAccess || !!remoteCredentialHost) && !!credentialHost, page).then(value => { messages = value; });
          const concurrent = ['stop', 'workflow-stop', 'bot-credential-input', 'bot-credentials-manage', 'navigate', 'conversation-draft', 'conversation-takeover', 'resolve', 'ready', 'bot-git-folders', 'bot-git-repository', 'bot-git-review', 'bot-git-workspace', 'project-server-check', 'verify', 'logout', 'usage', 'resource', 'resource-data', 'resource-refresh', 'resource-select', 'resource-bridge', 'resource-method-state', 'resource-method-reply', 'resource-method-close', 'resource-kanban-diagnostics', 'kanban-bridge', 'kanban-board', 'kanban-method-state', 'kanban-page-close', 'kanban-method-reply', 'kanban-methods', 'kanban-diagnostics'].includes(message.type)
            || message.type === 'agent-command' && message.command?.type === 'cancel';
          const task = concurrent ? operation() : mutations.catch(() => undefined).then(operation);
          if (!concurrent) { mutations = task; }
          pendingMessages.add(task);
          try { await task; } finally { pendingMessages.delete(task); }
          json(response, 200, { messages: messages.map(message => message.type === 'state' || message.type === 'project-configuration-result' || message.type === 'project-configuration-upload-result' ? message : redactProjectData(message, [...sensitiveTokens], false)) }); return;
        }
        if (url.pathname.startsWith('/api/file/') && request.method === 'GET') {
          const file = await runtime.readFile(project, decodeURIComponent(url.pathname.slice('/api/file/'.length)));
          const bytes = await readFile(file.path); const safeType = /^(?:image\/(?:png|jpeg|gif|webp|avif)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+)$/.test(file.reference.mimeType);
          response.writeHead(200, { 'Content-Type': safeType ? file.reference.mimeType : 'application/octet-stream', 'Content-Disposition': `${safeType ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.reference.name)}`, 'Cache-Control': 'no-store' }); response.end(bytes); return;
        }
        json(response, 404, { message: 'Unknown API endpoint.' }); return;
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') { json(response, 405, { message: 'Method not allowed.' }); return; }
      if (url.pathname === '/favicon.ico') { response.writeHead(204); response.end(); return; }
      if (url.pathname === '/' || /^\/resource\/[a-f\d-]{36}$/.test(url.pathname)) {
        const base = (options.host ? studioPreviewMount(request) : '') + (options.mount?.basePath ?? '');
        const ancestors = options.host || options.remoteViewer ? "'self' vscode-webview: vscode-file: https://*.vscode-cdn.net https://*.vscode-webview.net http://127.0.0.1:* http://localhost:*" : "'self' vscode-webview:";
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https: http:; font-src 'self' data:; connect-src 'self'; media-src 'self' blob:; frame-src 'self' https: http:; object-src 'none'; base-uri 'none'; frame-ancestors ${ancestors}; form-action 'self'` });
        const ui = url.pathname !== '/' ? 'resource-preview' : isKanban ? 'kanban-workspace' : isProject ? 'workflow-workspace' : 'workflow-ui';
        response.end(`<!doctype html><html lang="${locale()}" data-theme="${options.theme ?? 'auto'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="steamharness-project" content="${key}"><meta name="steamharness-base" content="${base}"><title>Workflow</title><link rel="stylesheet" href="${base}/assets/codicons/codicon.css"><link rel="stylesheet" href="${base}/assets/${ui}.css"><link rel="stylesheet" href="${base}/assets/theme.css"></head><body data-surface="${options.host?.surface ?? 'editor'}" data-account-host="${hostManaged || !!options.remoteViewer}" data-platform="${platformUi}"${options.remoteViewer ? ' data-remote-viewer="true"' : ''}><div id="app"></div><script src="${base}/assets/${ui}.js" defer></script></body></html>`); return;
      }
      if (await serveWebAsset(path.join(cliRoot(), 'dist/web'), url.pathname, request, response)) return;
      json(response, 404, { message: 'Not found.' });
    })().catch(error => { if (!response.headersSent) { json(response, 400, { message: String(redactProjectData((error as Error).message, [...sensitiveTokens])) }); } else { response.end(); } });
  });
  try { if (!options.mount) await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(options.port ?? 0, '127.0.0.1', () => { server.off('error', reject); resolve(); }); }); }
  catch (error) { ownership?.close(); configurations.close(); resources.close(); conversationController?.dispose(); projectController?.dispose(); await kanbanController?.close(); runtime.dispose(); throw error; }
  origin = options.mount?.origin ?? `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  activity = createLocalActivityWriter(activityDirectory, { ...project, projectDirectory: projectDir }, () => {
    const sessions = conversationController?.sessions ?? [];
    const executing = conversationController?.executingIds;
    // Durable child turns can be displayed in another session of the same local worker.
    const localSessions = new Set(executing?.size ? sessions.filter(session => executing.has(session.agentOwnerId ?? session.id)).map(session => session.id) : []);
    return {
      identity: connection && account.user ? `${connection.serverUrl}\n${account.user.userId}` : '',
      runs: summarizeLocalRuns(projectController?.runs, conversationController?.sessions),
      kanbanRunning: kanbanController?.methods.running,
      isExecuting: run => projectController?.isExecuting(run.id) ?? (run.sessionId !== undefined && localSessions.has(run.sessionId)),
      queued: sessions.reduce((total, session) => total + (session.queuedInputs?.length ?? 0), 0),
      queuedInputIds: sessions.flatMap(session => (session.queuedInputs ?? []).map(input => input.id)),
    };
  }, message => process.stderr.write(`${message}\n`),options.onStudioRunChange);
  await activity.publish().catch(error => process.stderr.write(`Local activity: ${String(error)}\n`));
  conversationController?.recover();
  let refreshingHistory = false;
  let accessSignature = '';
  const historyPoll = conversationHistory && !folderBot?.background ? setInterval(() => {
    if (refreshingHistory || !clients.size && !project.conversation?.recovery?.enabled) return;
    refreshingHistory = true;
    void refreshHistory().then(() => {
      if (storageReady) conversationController?.recover();
      if (clients.size && artifactStore?.removalRevision) {
        const revision = artifactStore.removalRevision();
        if (revision !== artifactRemovalRevision) { artifactRemovalRevision = revision; broadcast(); }
      }
      const signature = JSON.stringify([...clients].map(client => {
        const id = clientIds.get(client) ?? '', selected = selections.get(id) ?? controller.activeId;
        return [id, selected, selectAccess(id, selected)];
      }));
      if (signature !== accessSignature) { accessSignature = signature; broadcast(null); }
    }).catch(error => process.stderr.write(`Conversation history: ${String(error)}\n`)).finally(() => { refreshingHistory = false; });
  }, 1_000) : undefined;
  historyPoll?.unref();
  let refreshingProjectHistory = false;
  const workflowPoll = workflowAccess && setInterval(() => {
    if (refreshingProjectHistory || closing || !clients.size && !workflowHistory?.ownsHistory && !options.mount) return;
    refreshingProjectHistory = true;
    void workflowAccess.refresh().catch(error => process.stderr.write(`Workflow history: ${String(error)}\n`))
      .finally(() => { refreshingProjectHistory = false; });
  }, 1_000);
  workflowPoll?.unref();
  return {
    handle: (request: IncomingMessage, response: ServerResponse) => { server.emit("request", request, response); },
    gitCommand: async (input: GitCommand) => {
      if (!gitWorkspace || closing || !storageReady) throw new Error(t('Git is unavailable for this conversation.'));
      // Remote operations require host confirmation and share the queue with sends and local branch switches.
      const command = mutations.catch(() => undefined).then(() => gitWorkspace.command(input));
      mutations = command.then(() => undefined, () => undefined);
      return command;
    },
    hostTurn: async (input: Record<string, unknown>) => {
      const id = input.conversationId;
      const requestId = input.requestId;
      if (options.host?.surface !== 'editor' || folderBot?.background === false || !entryConversations || !storageReady || typeof id !== 'string' || !/^[a-f\d-]{36}$/i.test(id)
        || typeof requestId !== 'string' || !/^[a-f\d-]{36}$/i.test(requestId)) throw new Error('Background conversation unavailable.');
      if (input.action === 'credential' && Object.keys(input).some(key => !['action', 'conversationId', 'requestId', 'pendingId', 'allowBotCredentials'].includes(key))) throw credentialUnavailable();
      const restore = folderBot?.background === true || input.action === 'recover';
      const admit = !!folderBot && ['submit', 'resolve', 'recover'].includes(String(input.action));
      if (restore || input.action !== 'turn') await ownership?.assertWritable(id);
      const release = restore || input.action !== 'turn' ? await ownership?.hold(id) : undefined;
      try {
        await refreshHistory(restore ? id : undefined);
        if (admit) {
          if (!isHostConversation(id) && (input.action !== 'submit' || controller.sessions.some(session => session.id === id))) throw new Error('Background conversation unavailable.');
          backgroundAdmissions.add(id);
        }
        const previous = backgroundCredentialTurns.get(id);
        const credentialAdmission = !!backgroundCredentialMode && input.allowBotCredentials === true;
        if (input.action === 'submit' || input.action === 'recover') {
          if (credentialAdmission) backgroundCredentialTurns.set(id, requestId);
          else backgroundCredentialTurns.delete(id);
        }
        if (input.action === 'stop' && previous === requestId) backgroundCredentialTurns.delete(id);
        const credentials = backgroundCredentialHost && backgroundCredentialMode && {
          available: backgroundCredentialMode, authorized: credentialAdmission && backgroundCredentialTurns.get(id) === requestId,
          host: (entryId: string, action: Parameters<BotCredentialHost>[1], signal?: AbortSignal) => {
            if (backgroundCredentialTurns.get(id) !== requestId || action.action === 'manage' || action.action === 'capture' && action.slot.kind === 'structured' && !options.host?.localBotCredentialStructured) throw credentialUnavailable();
            return backgroundCredentialHost(entryId, action, signal ? AbortSignal.any([signal, credentialLifetime.signal]) : credentialLifetime.signal,
              { conversationId: id, requestId });
          },
        };
        try {
          const result = await hostConversation(controller, entryConversations, runtime, project, input, !!folderBot, credentials);
          const turn = result as { status?: string; pending?: unknown; recovering?: unknown; stopping?: unknown };
          if (input.action === 'turn') {
            if (previous === requestId && !turn.pending && !turn.recovering && !turn.stopping
              && ['missing', 'success', 'failed', 'aborted', 'cancelled', 'timed_out', 'paused'].includes(turn.status ?? '')) backgroundCredentialTurns.delete(id);
            return redactProjectData({ ...turn, ...(backgroundCredentialMode && { credentialMode: backgroundCredentialMode, backgroundCredentialProtocolVersion: 1 }) }, [...sensitiveTokens]);
          }
          return redactProjectData(result, [...sensitiveTokens]);
        } catch (error) {
          if (credentialAdmission && previous !== requestId && (input.action === 'submit' || input.action === 'recover') && backgroundCredentialTurns.get(id) === requestId) {
            if (previous) backgroundCredentialTurns.set(id, previous);
            else backgroundCredentialTurns.delete(id);
          }
          throw error;
        }
      } finally {
        if (admit) backgroundAdmissions.delete(id);
        release?.();
        if (restore || input.action !== 'turn') broadcast();
      }
    },
    // Only the Studio stdio control channel can call this, never a Web client.
    readModelRequest: (sessionId: string, messageId: string, executionId: string) => {
      if (options.host?.surface !== 'editor' || !storageReady) return;
      const request = conversationController?.sessions.find(session => session.id === sessionId)?.messages
        .find(message => message.role === 'assistant' && message.id === messageId)?.modelRequest;
      if (request?.executionId === executionId) return redactProjectData(request.previous?.length
        ? { requests: [...request.previous, request.snapshot] } : request.snapshot, [...sensitiveTokens], false);
    },
    openRunView: (async (source, target) => {
      const owner = viewRevision;
      const current = () => !closing && !source.signal.aborted && storageReady && owner === viewRevision
        && source.userId === account.user?.userId && source.projectId === project.id && target.entryId === project.entryId;
      if (!projectController || !current()) throw new Error('Workflow runtime unavailable.');
      await workflowAccess?.refresh();
      return createRunView({ project, controller: projectController, runtime, current, target,
        resolveEntryCard: options.remoteViewer ? undefined : resolveEntryCard,
        assets: path.join(cliRoot(), 'dist/web'), language: locale(), access: workflowAccess,
        revision: () => authRevision, parameters: () => parameterRevision, changed: broadcast, publicState, serverInstanceId });
    }) satisfies OpenRunView,
    invokeEntry: async (call: AggregateEntryCall): Promise<unknown> => {
      call.abortSignal?.throwIfAborted();
      if (options.cliBackground && !historyCopy || call.dependency && (!historyCopy || call.dependency.targetCopy !== historyCopy)) throw projectError('PROJECT_BINDING_CHANGED');
      if (call.projectId !== project.id || !call.dependency && call.actor.userId !== account.user?.userId) throw new Error('The entry caller identity changed.');
      if (!storageReady) throw new Error(storageError ?? 'Runtime storage is unavailable.');
      call.abortSignal?.throwIfAborted();
      if (call.action === 'preview') {
        const {input,dependency} = call;
        const epoch = authRevision;
        const check = () => {
          call.abortSignal?.throwIfAborted();
          if (closing || !storageReady || options.remoteViewer || epoch!==authRevision || project.kanban?.webApp || folderBot?.background)
            throw projectError('PROJECT_HOST_UNAVAILABLE');
        };
        check();
        const appearance = previewAppearance(project);
        if (input.mode==='check') return {...appearance,id:project.entryId,status:'idle',entryId:project.entryId,kind:project.projectType};
        if (kanbanController) {
          if (input.mode==='asset') return entryBoards.read(String(input.path),input.frame===true,dependency?.bindingId);
          return {...appearance,kind:'kanban',status:'idle',id:project.entryId,entryId:project.entryId,
            board:entryBoards.create(project,kanbanController,dependency?.bindingId)};
        }
        if (projectController) {
          const read = async () => {
            if (dependency && !input.runId) {
              const latest=projectController.runs.find(run=>run.historyCopy===dependency.targetCopy && run.entryRequest?.bindingId===dependency.bindingId);
              if (!latest) return {...appearance,kind:'run',entryId:project.entryId,status:'idle',id:''};
              input.runId=latest.id;
            }
            const run = projectController.runs.find(run=>run.id===input.runId);
            if (!run) throw new Error(t('Run no longer exists.'));
            const foreign = !!dependency && run.entryRequest?.bindingId!==dependency.bindingId;
            if (dependency && (run.historyCopy!==dependency.targetCopy || !dependency.allow.includes('read') ||
                foreign && !dependency.allow.includes('readAllHistory'))) throw projectError('PROJECT_HISTORY_DENIED');
            const page = await projectController.outputPage(run.id);
            check();
            const preview = previewRun(project.entryId,run,(foreign ? historyText(page.items) : page.items) as import('./workflow-types').OutputItem[],foreign);
            return publicState(redactProjectData({...appearance,...preview},[...sensitiveTokens]));
          };
          return workflowAccess ? workflowAccess.run('read',read) : read();
        }
        await refreshHistory(); check();
        const session = controller.sessions.find(item=>item.id===input.sessionId);
        if (!session || session.origin || isHostConversation(session.id) || archivedConversation(project,session)
            || dependency && !dependencyConversationVisible(session,controller.sessions,dependency)) throw projectError('PROJECT_HISTORY_DENIED');
        const state = botProjection(session,conversationRevision,true);
        const visible = dependency ? dependencyBotState(state,session,{...call,input:{type:'snapshot',requestId:input.requestId}}) : state;
        return {...appearance,...previewBot(visible,typeof input.requestId==='string' ? input.requestId : undefined)};
      }
      if (call.action === 'runs') throw new Error('Run requests must be admitted by the aggregate host.');
      if (call.action === 'kanban') {
        if (!kanbanController || !options.mount?.invokeEntry || options.remoteViewer || call.readOnly || call.entryId !== project.entryId) {
          throw Object.assign(new Error('Local Kanban unavailable.'),{code:'ENTRY_RUNTIME_UNAVAILABLE'});
        }
        const result = await kanbanController.boardOperation(call.input,call.abortSignal ?? new AbortController().signal,(mapped,signal) =>
          options.mount!.invokeEntry!({...call, action:call.input.action === 'describe' ? 'workflow-description' : 'workflow-control',
            viaBoard:project.entryId, entryId:String(mapped.input.entryId), input:mapped.input, abortSignal:signal}));
        return call.dependency && result != null ? publicState(redactProjectData(result,[...sensitiveTokens])) : result;
      }
      if (call.action === 'workflow-description') {
        if (!entryWorkflows || call.input.entryId !== project.entryId) throw new Error('Workflow unavailable.');
        return entryWorkflows.describe(String(call.input.entrypointId));
      }
      if (call.action === 'workflow-control') {
        if (!entryWorkflows) throw new Error('The target is not a Workflow.');
        if (call.input.action === 'operations') return publicState(project.entrypoints.map(({id,title,description}) => ({id,title,description})));
        if (call.input.action === 'call') await workflowAccess?.refresh();
        const action = () => entryWorkflows.invoke(call.input, call.sourceEntryId, call.readOnly, call.abortSignal,
          {conversationId:call.sourceConversationId,runId:call.sourceRunId,...(call.dependency && {projectId:call.dependency.sourceProjectId})},
          call.entryChain,call.dependency?.bindingId,call.dependency);
        const write = !call.readOnly && (call.input.action === 'start' || call.input.action === 'stop');
        const result = await (workflowAccess && call.input.action !== 'call' ? workflowAccess.run(write ? 'write' : 'read', action) : action());
        return result === undefined ? null : publicState(call.dependency ? redactProjectData(result,[...sensitiveTokens]) : result);
      }
      if (!entryConversations) throw new Error('The target is not a Conversation.');
      if (call.action === 'bot') {
        if (!options.mount || call.entryId !== project.entryId || !call.entryChain?.length || call.readOnly || options.remoteViewer || folderBot?.background) {
          throw new Error('Local Bot unavailable.');
        }
        const input = call.input, epoch = authRevision, config = parameterRevision;
        validateBotOperation(input);
        const check = () => {
          call.abortSignal?.throwIfAborted();
          if (closing || !storageReady || epoch !== authRevision || config !== parameterRevision) throw new Error('The Bot runtime changed.');
        };
        await refreshHistory(); check();
        const binding = call.dependency?.bindingId;
        const visible = (session:ConversationSession) => !isHostConversation(session.id) && (!options.cliBackground || session.historyCopy===historyCopy)
          && (!call.dependency || dependencyConversationVisible(session,controller.sessions,call.dependency));
        if (input.type === 'list') return publicState(controller.sessions.filter(visible).map(botSummary));
        const requested = String(input.sessionId), clientId = crypto.randomUUID();
        const id = binding && !controller.sessions.some(item=>item.id===requested)
          ? nativeBotId(`dep-${requested}`,`${binding}:${project.entryId}`) : requested;
        if (binding) {
          const existing = controller.sessions.find(item=>item.id===id);
          const mayCreate = input.type === 'ask' || input.type === 'send' || input.type === 'open' && call.dependency!.allow.includes('send');
          if (existing ? !visible(existing) || existing.dependencyBinding!==binding && !['open','snapshot'].includes(String(input.type)) : !mayCreate) throw projectError('PROJECT_HISTORY_DENIED');
          input.sessionId = id;
          if (input.type === 'session-action') input.id = id;
        }
        const session = () => {
          check(); assertLocalConversation(id);
          const selected = controller.sessions.find(item => item.id === id);
          if (selected && (!visible(selected) || binding && selected.dependencyBinding !== binding && !['open','snapshot'].includes(String(input.type)))) throw projectError('PROJECT_HISTORY_DENIED');
          if (!selected || selected.agentOwnerId && isHostConversation(selected.agentOwnerId)) throw new Error(t('Conversation no longer exists.'));
          return selected;
        };
        const projectState = () => {
          const current = session();
          const state = botProjection(current,conversationRevision,!!ownership?.hasWriter(id));
          return call.dependency ? dependencyBotState(state,current,call) : state;
        };
        if (input.type === 'open' && !controller.sessions.some(item => item.id === id)) {
          const release = await ownership?.edit(id,clientId,check);
          try {
            await refreshHistory(); check(); assertLocalConversation(id);
            if (!controller.sessions.some(item => item.id === id)) {
              if (call.dependency && !call.dependency.allow.includes('send')) throw projectError('PROJECT_HISTORY_DENIED');
              await controller.navigate(id,[{id,create:true,draft:{text:'',attachments:[]}}],false,undefined,binding);
            }
          } finally { release?.(); }
        }
        if (input.type === 'open' || input.type === 'snapshot') return {state:projectState(),replies:[]};
        const params = input.params as ParamValues | undefined;
        if (params && Object.keys(botParams(params)).length !== Object.keys(params).length) throw new Error('Invalid Bot parameter.');
        let replies: Message[] = [];
        if (input.type === 'send' || input.type === 'ask' || input.type === 'stop') {
          const release = await ownership?.edit(id,clientId,check);
          try {
            await refreshHistory();
            assertLocalConversation(id);
            if (input.type !== 'stop') {
              if (['/compact','/summarize'].includes(String(input.text))) throw new Error('Bot calls require a message, not a session command.');
              const current = controller.sessions.find(item => item.id === id);
              if (current) session();
              if (!current && input.editingQueueId) throw new Error(t('Queued message no longer exists.'));
              if (current && input.mode === 'reject' && sessionRunning(current)) throw new Error(t('The current session is running.'));
              if (binding && !current) await controller.navigate(id,[{id,create:true,draft:{text:'',attachments:[]}}],false,undefined,binding);
              const caller = {entryId:call.sourceEntryId,conversationId:call.sourceConversationId,runId:call.sourceRunId,
                ...(call.dependency && {projectId:call.dependency.sourceProjectId})};
              await entryConversations.submit({...input,conversationId:id},{signal:call.abortSignal,origin:{caller,chain:call.entryChain}});
              // A foreground ask belongs to this caller until it finishes or hands
              // control to the user. A background send has no such lifetime link.
              if (input.type === 'ask' && call.abortSignal) {
                const signal = call.abortSignal, requestId = String(input.requestId);
                const detach = () => { entryObservers.delete(observe); signal.removeEventListener('abort',cancel); };
                const active = () => {
                  const target = controller.sessions.find(item => item.id === id && !item.origin);
                  if (!target || epoch !== authRevision || config !== parameterRevision || closing || target.messages.some(message => message.pendingInput)) return;
                  const queued = target.queuedInputs?.find(item => (item.requestId ?? item.id) === requestId);
                  const running = target.messages.some(message => message.role === 'assistant' && (message.sessionRequestId ?? message.id) === requestId && !messageSettled(message));
                  if (queued || running || target.agentInputs?.[requestId]) return {target,queued};
                };
                const observe = () => { if (!active()) detach(); };
                const cancel = () => {
                  detach();
                  const task = active();
                  if (!task || !ownership?.owns(id)) return;
                  const stop = task.queued ? controller.removeQueued(task.queued.id,task.target) : controller.stop(task.target);
                  void stop.catch(() => {});
                };
                if (signal.aborted) cancel();
                else if (active()) { entryObservers.add(observe); signal.addEventListener('abort',cancel,{once:true}); }
              }
              replies.push({type:'sent',requestId:input.requestId});
            } else if (input.requestId) {
              await stopEntryRequest(session(),String(input.requestId));
            } else await controller.stop(session());
          } finally { release?.(); }
        } else {
          const current = session();
          const message = scopeConversationViewMessage(input,id,project.uri,clientId);
          if (message.type === 'resolve') message.params = {...current.parameterValues?.[''],...params};
          rememberSelection(clientId,id);
          try {
            const output = await handleMessage(message,false,false,call.abortSignal,id);
            for (const reply of output) {
              if (reply.type === 'preview') replies.push({type:'preview',content:publicState(redactProjectData(reply.content,[...sensitiveTokens]))});
              if (reply.type === 'params') replies.push({type:'params',stale:reply.stale,error:reply.error});
            }
          } finally { selections.delete(clientId); ownership?.detach(clientId); }
        }
        check();
        return {state:input.action === 'delete' ? undefined : projectState(),replies};
      }
      if (call.action === 'kanban-bot-list') {
        await refreshHistory();
        return publicState(controller.sessions.filter(session => !isHostConversation(session.id)).map(botSummary));
      }
      throw new Error('Unsupported entry operation.');
    },
    openConversationView: (async (source, target, emit) => {
      if (!controller || !entryConversations || !storageReady || options.remoteViewer || source.projectId !== project.id || source.userId !== account.user?.userId) throw new Error('Conversation runtime is unavailable.');
      const owner = viewRevision;
      const sessionId = (key:string) => target.submit ? key : nativeBotId(key,`${project.id}:${project.entryId}`);
      let id = sessionId(target.conversationId), layout: 'workspace' | 'conversation' | undefined, revision = 0;
      // A group's composer and its focused Bot view belong to one page. They
      // may share a session writer; another page still gets a different identity.
      // A remounted iframe may reuse viewId while its predecessor is still closing.
      const clientId = crypto.randomUUID();
      const writerId = conversationViewClientId(source.entryId, source.clientId, 'bot');
      const lifetime = new AbortController();
      const signal = source.signal ? AbortSignal.any([source.signal, lifetime.signal]) : lifetime.signal;
      let closed = false, bound = false;
      // Background profile checks advance authEpoch even when identity is unchanged.
      const currentView = () => !closing && !signal.aborted && storageReady && owner === viewRevision && source.userId === account.user?.userId
        && (!bound || !isHostConversation(id) && controller.sessions.some(session => session.id === id));
      const check = () => { if (!currentView()) throw Object.assign(new Error('The conversation view expired. Reopen it.'), { code: 'KANBAN_BRIDGE_SESSION_INVALID' }); };
      await refreshHistory();
      check();
      assertLocalConversation(target.conversationId);
      assertLocalConversation(id);
      if (!controller.sessions.some(session => session.id === id)) {
        if (target.existingOnly) throw new Error(t('Conversation no longer exists.'));
        await ownership?.assertWritable(id);
        const release = await ownership?.hold(id);
        try { check(); await controller.navigate(id, [{ id, create: true, draft: { text: '', attachments: [] } }], false); }
        finally { release?.(); }
      }
      check();
      await ownership?.acquire(id);
      // Acquiring the writer can replace stale records. Bind to the refreshed session, never its old object.
      await refreshHistory();
      const session = controller.sessions.find(session => session.id === id);
      bound = true;
      check(); rememberSelection(clientId, id);
      ownership?.shareWriter(clientId, writerId);
      ownership?.select(clientId, id);
      const close = () => {
        if (closed) return;
        closed = true; lifetime.abort(); source.signal?.removeEventListener('abort', close); entryObservers.delete(notify);
        selections.delete(clientId); navigationSequences.delete(clientId); ownership?.detach(clientId);
        broadcast();
      };
      const snapshot = () => {
        check();
        const current = state(clientId, id);
        const fixHostPermissions = <T extends { fields: Project['fields'] }>(entry: T): T => ({
          ...entry,
          fields: entry.fields.map(field => field.userSetting?.key === 'agent.permissionPolicy'
            ? { ...field, userSetting: { ...field.userSetting, mode: 'fixed' as const } }
            : field),
        });
        const embeddedProject = {
          ...fixHostPermissions(current.project),
          entrypoints: current.project.entrypoints.map(fixHostPermissions),
        };
        // Project/account configuration is managed by the enclosing host.
        return { ...current, project: embeddedProject, aggregate: undefined, configurations: undefined, account: undefined, botMemoryDirectories: undefined, botGit: undefined, botGitFolders: undefined,
          sessions: current.sessions.filter((session: ConversationSession) => !isHostConversation(session.id) && (layout === 'workspace' || session.id === id)), activeId: id };
      };
      const botState = () => {
        check();
        const selected = controller.sessions.find(session => session.id === id)!;
        return { type: 'bot-state', value: botProjection(selected,++revision,selectAccess(clientId, id).readOnly) };
      };
      const states = (): Message[] => [botState(), ...(layout ? [snapshot()] : [])];
      const notify = () => {
        if (currentView()) emit(states());
        else if (!closed) { close(); emit([{type:'bot-closed'}]); }
      };
      const select = async (next: string) => {
        assertLocalConversation(next);
        if (!controller.sessions.some(session => session.id === next && !session.origin)) throw new Error(t('Conversation no longer exists.'));
        await ownership?.acquire(next);
        check(); id = next; rememberSelection(clientId, id); ownership?.select(clientId, id);
      };
      entryObservers.add(notify);
      source.signal?.addEventListener('abort', close, { once: true });
      try {
        if (target.draft && session && !session.draft?.text && !ownership?.select(clientId, id).readOnly) {
          const release = await ownership!.edit(id, clientId, check);
          try { check(); if (!session.draft?.text) await controller.updateDraft(id, target.draft, session.draft?.attachments ?? []); }
          finally { release(); }
        }
        check();
        return { close,
          render: async (proof, depth) => {
            check();
            return conversationViewHtml(path.join(cliRoot(), 'dist/web'), target.viewId, id, target.locale ?? locale(), !!target.submit, proof, depth);
          },
          request: async (input: Message, native = false): Promise<Message[]> => {
            check();
            if (native && input.type === 'open-user-setting') {
              if (!layout || (input.sessionId !== undefined && input.sessionId !== id)
                || (input.key !== 'agent.model' && input.key !== 'agent.permissionPolicy')) throw new Error(t('This resource no longer exists.'));
              return [{ type: 'open-user-setting', key: input.key }];
            }
            if (native && (input.type === 'open-entry-card' || input.type === 'preview-entry-card')) {
              if (!layout || input.sessionId !== id || typeof input.messageId !== 'string' || !input.messageId) {
                throw new Error(t('This resource no longer exists.'));
              }
              return [await resolveEntryCard({ sessionId: id, messageId: input.messageId, cardId: input.cardId },input)];
            }
            if (input.type === 'view-state') return [botState()];
            if (input.type === 'entry-send' || input.type === 'view-turn') {
              if (target.submit || input.sessionId !== id) throw new Error('The conversation view target changed.');
              const selected = id, requestId = nativeBotId(input.requestId,id);
              const current = () => {
                check();
                if (selected !== id) throw new Error('The conversation view target changed.');
                return controller.sessions.find(item => item.id === selected)!;
              };
              const sending = input.type === 'entry-send';
              const release = sending || input.stop === true ? await ownership!.edit(selected,clientId,current) : undefined;
              try {
                await refreshHistory();
                const session = current();
                if (!sending) {
                  if (input.stop === true) await stopEntryRequest(session,requestId);
                  return [{type:'bot-turn',value:botTurn(botState().value,requestId)}];
                }
                const submit = {...input,type:'send',requestId};
                validateBotOperation(submit);
                if (Object.keys(botParams(input.params)).length !== Object.keys(input.params).length) throw new Error('Invalid Bot parameter.');
                if (['/compact','/summarize'].includes(input.text)) throw new Error('Bot calls require a message, not a session command.');
                await entryConversations.submit({...submit,conversationId:selected},{signal,origin:{caller:{entryId:source.entryId},chain:[source.entryId]}});
                current();
                return [botState(),{type:'sent',requestId:input.requestId,nativeRequestId:requestId}];
              } finally { release?.(); }
            }
            if (input.type === 'view-unmount') { layout = undefined; return []; }
            if (input.type === 'view-mount' || input.type === 'view-mode') {
              if (input.mode !== 'workspace' && input.mode !== 'conversation') throw new Error('Invalid Bot layout.');
              if (input.type === 'view-mount') {
                assertConversationUi(input.ui); target.ui = structuredClone(input.ui);
                // A new document starts its own navigation sequence at one.
                navigationSequences.delete(clientId);
              }
              layout = input.mode;
              return [{ type: 'conversation-layout', mode: layout }, ...states()];
            }
            if (input.type === 'view-select') {
              if (input.sessionId !== id || typeof input.id !== 'string') throw new Error('The conversation view target changed.');
              if (input.create === true) {
                if (!sessionIdPattern.test(input.id) || controller.sessions.some(item => item.id === input.id)) throw new Error('Invalid new session.');
                const release = await ownership?.edit(input.id, clientId, check);
                try { await controller.navigate(input.id, [{ id: input.id, create: true, draft: { text: '', attachments: [] } }], false); }
                finally { release?.(); }
              }
              assertLocalConversation(input.id);
              await select(sessionId(input.id)); return [{ type: 'conversation-selected', id }, ...states()];
            }
            if (passiveConversationViewMessage(input.type)) return [];
            // A debounced native parameter request can arrive after the SDK has switched sessions.
            const staleParams = () => [{ type: 'params', stale: true, sessionId: input.sessionId, projectUri: project.uri, requestId: input.requestId }];
            if (input.type === 'resolve' && input.sessionId !== undefined && input.sessionId !== id) return staleParams();
            const message = scopeConversationViewMessage(input, id, project.uri, clientId, layout === 'workspace', native);
            if (native && input.type === 'trace' && input.studioTrace === true) {
              // Return only the mounted conversation, not the workspace, credentials
              // or a second JSON preview. Never trust a snapshot from the iframe.
              const current = controller.sessions.find(item => item.id === id && !item.origin);
              const answer = current?.messages.find(item => item.role === 'assistant' && item.id === input.messageId);
              if (!layout || !current || input.sessionId !== id || !answer || !input.messageId ||
                input.runId !== undefined && input.runId !== answer.runId) throw new Error(t('This resource no longer exists.'));
              const { title, messages } = publicSession(current);
              return [{ type: 'state', project: { id: project.id, entryId: project.entryId, name: project.name, projectType: project.projectType },
                activeId: id, sessions: [{ id, title, messages }] }];
            }
            if (['resolve', 'send', 'command'].includes(message.type) && message.params && typeof message.params === 'object') {
              // The project may choose model parameters, but not increase its host-granted permissions.
              const fields = projectParameters(project, message.entrypointId).fields;
              for (const field of fields) {
                if (field.userSetting?.key !== 'agent.permissionPolicy' && field.name !== 'permissionPolicy') continue;
                if (message.params[field.name] !== undefined && !['', 'inherit', userSettings.agent.permissionPolicy].includes(message.params[field.name])) {
                  throw new Error('Bot permissions are managed by the host.');
                }
              }
            }
            if (message.type === 'ready') return [{ type: 'connection', status: 'connected' }, { type: 'conversation-ui', ui: target.ui },
              { type: 'conversation-layout', mode: layout ?? 'conversation' }, botState(), snapshot()];
            if (message.type === 'view-ui') { assertConversationUi(message.ui); target.ui = structuredClone(message.ui); return [{ type: 'conversation-ui', ui: target.ui }]; }
            if (message.type === 'session-action') {
              if (!controller.sessions.some(item => item.id === message.id && !item.origin)) throw new Error(t('Conversation no longer exists.'));
              if (message.action === 'rename' && (typeof message.title !== 'string' || !message.title.trim())) throw new Error('Invalid title.');
              if (message.action === 'delete' && message.id === id) {
                await ownership?.assertWritable(id, clientId);
                check();
                if (message.id !== id) throw new Error('The conversation view target changed.');
                const other = controller.sessions.find(item => item.id !== id && !item.origin && !item.agentOwnerId);
                if (other) await select(other.id);
                else {
                  const nextId = globalThis.crypto.randomUUID();
                  await controller.navigate(nextId, [{ id: nextId, create: true, draft: { text: '', attachments: [] } }], false);
                  await select(nextId);
                }
                message.sessionId = id;
              }
            }
            if (message.type === 'navigate') {
              assertLocalConversation(message.id);
              for (const update of message.updates) assertLocalConversation(update.id);
            }
            if (message.type === 'draft' && (typeof message.text !== 'string' || message.text.length > 100_000)) throw new Error('Invalid draft.');
            if (message.type === 'send' && !message.attachments?.length && !message.references?.length && (typeof message.text !== 'string' || !message.text.trim())) throw new Error('An empty message cannot be sent.');
            if (message.type === 'send' && target.submit && !message.editingQueueId) {
              const adapter = target.submit;
              if (message.attachments?.length || message.references?.length) throw new Error('This Workflow submission adapter accepts text and parameters.');
              const release = await ownership!.edit(id, clientId, check);
              try {
                check();
                const result = await options.mount!.invokeEntry!({ projectId: project.id, actor: { userId: source.userId, isSystemAdmin: false }, abortSignal: signal,
                  entryId: adapter.entryId, sourceEntryId: source.entryId, sourceConversationId:id, action: 'workflow-control',
                  input: { action:'call',entryId:adapter.entryId,entrypointId:adapter.entrypointId,requestId:message.requestId,
                    params:{payload:{...adapter.payload,conversationId:id,text:message.text,params:message.params,requestId:message.requestId}} } }) as { data?: { errCode?: number; errMessage?: string; data?: { id: string; conversationId: string }[] } };
                check();
                if (!result?.data || !Number.isSafeInteger(result.data.errCode)) throw Object.assign(new Error('The Workflow did not acknowledge the submission.'), { code: 'KANBAN_SUBMISSION_INVALID_RECEIPT' });
                if (result.data.errCode !== 0) throw Object.assign(new Error('The Workflow rejected the message.'), {
                  code: 'KANBAN_SUBMISSION_REJECTED', publicMessage: result.data.errMessage,
                });
                const receipts = Array.isArray(result.data.data) ? result.data.data : [];
                if (receipts.some(receipt => typeof receipt?.id !== 'string' || !receipt.id || typeof receipt.conversationId !== 'string' || !receipt.conversationId)) throw Object.assign(new Error('The Workflow returned an invalid durable receipt.'), { code: 'KANBAN_SUBMISSION_INVALID_RECEIPT' });
                const own = receipts?.find(receipt => receipt.conversationId === id);
                const receiptId = own?.id ?? receipts?.[0]?.id;
                if (typeof receiptId !== 'string' || !receiptId) throw Object.assign(new Error('The Workflow did not return a durable receipt.'), { code: 'KANBAN_SUBMISSION_INVALID_RECEIPT' });
                return [...states(), { type: 'sent', projectUri: project.uri, sessionId: id, requestId: message.requestId, receiptId,
                  external: !own || target.ui?.presentation === 'composer', submissionResult: receipts }];
              } finally { release(); }
            }
            // Editing a persisted queued input retains its Core identity; Bot context
            // freezes the edited text when that queued turn actually starts.
            const previous = id;
            // The reply's client state pins its selection. Never repin the previous session after navigation.
            const replies = await handleMessage(message, false, false, signal, message.type === 'navigate' ? message.id : id);
            if (message.type === 'resolve' && (!currentView() || previous !== id)) return staleParams();
            check();
            if (previous !== id) {
              throw new Error('The conversation view target changed.');
            }
            if (message.type === 'navigate' && message.id !== id && replies.some(reply => reply.type === 'navigated' && reply.activeId === message.id)) await select(message.id);
            return [...states(), ...replies.filter(reply => reply.type !== 'state').map(reply => publicState(reply))];
          },
        };
      } catch (error) { close(); throw error; }
    }) satisfies OpenConversationView,
    get running() { return projectController?.runs.some(run => run.status === "running") || conversationController?.sessions.some(sessionRunning) || kanbanController?.methods.running || false; },
    get reloadBusy() {
      return browserLogin.busy || !!projectController?.running || !!conversationController?.reloadBusy;
    },
    get pendingMessages() { return [...pendingMessages]; },
    get hasQueuedInput() { return !!conversationController?.sessions.some(session => session.queuedInputs?.length); },
    hostDetached: () => { if (hostKind === 'studio' && ownership) conversationPages?.hostDetached(); },
    origin, url: `${origin}${options.mount?.basePath ?? ""}/#session=${capability}`, project, configurations, controller, projectController, kanbanController,
    setHostUserSettings: async (value: UserSettings) => {
      const settings = parseUserSettings(value);
      if (JSON.stringify(settings) === JSON.stringify(userSettings)) return;
      userSettings = settings;
      rememberModelKeys(settings);
      applyUserSettings();
      ++parameterRevision;
      parameterStates.clear();
      projectActions?.invalidate();
      conversationController?.configurationChanged();
      await configurations.refresh().catch(() => undefined);
      broadcast();
    },
    setHostResourceProjects: (value: string[]) => {
      resourceProjects = value;
      resources.clear();
      if (project.conversation?.folderSelection?.enabled) {
        void syncRememberedWorkdir(true);
        broadcast();
      }
    },
    setHostWebApps: async (value: Record<string, WebAppBinding>) => {
      webApps = value;
      await kanbanController?.setWebAppBinding(value[project.entryId]);
    },
    setHostConnection: async (value: WebConnection | undefined, ai?: PlatformConnections['ai']) => {
      if (hostManaged && authIdentity !== undefined && JSON.stringify([value, ai]) === JSON.stringify([hostConnection, hostAiConnection])) { return; }
      const projectChanged = !hostManaged || value?.serverUrl !== hostConnection?.serverUrl || value?.accessToken !== hostConnection?.accessToken;
      if (projectChanged) { authEpoch++; authCheck?.abort(); resources.clear(); }
      hostConnection = value;
      hostAiConnection = ai;
      hostManaged = true; signedOut = !value;
      await refreshAuth(projectChanged);
    },
    close: () => closing ??= (async () => {
      credentialLifetime.abort();
      conversationPages?.close();
      entryObservers.clear();
      authEpoch++; authCheck?.abort();
      clearInterval(historyPoll);
      clearInterval(workflowPoll);
      configurations.close(); resources.close(); if (broadcastTimer) { clearTimeout(broadcastTimer); } unsubscribeLogin(); if (!options.mount) browserLogin.cancel(); conversationController?.dispose(); projectController?.dispose(); runtime.dispose();
      await kanbanController?.close();
      for (const client of clients) { client.end(); }
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      try {
        await conversationController?.idle(); if (storageReady) await conversationController?.persist();
        await projectController?.idle(); if (storageReady && workflowHistory?.ownsHistory) await projectController?.persist(); await pendingSave.catch(() => undefined);
      } finally { await ownership?.close(); await workflowHistory?.reset(); if (!options.runtimePersistence) await runtimePersistence?.close(); await activity?.close(); }
    })(),
  };
}
