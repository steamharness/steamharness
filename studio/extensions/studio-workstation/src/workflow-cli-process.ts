import { ActiveRuns, recordRun, runNoticeScope } from './notification-store';
import { openWebApp, type WebAppSession } from "./web-app-providers";
import { PROJECT_CALL_PROTOCOL, projectChannel, projectError, type ProjectInvocation, type ProjectRoute } from '@steamharness/project-manifest';
import { webAppFailureReason, type WebAppFailureReason } from "./web-app-errors";
import { t, locale as currentLocale } from './localization';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { childProcessWorkingDirectory, runtimeDataDirectory } from '../../../../cli/src/web/project-data-directory';
import { createRequire } from 'node:module';
import { followsStudio, waitForStudioRuntime, watchStudioRuntime } from './studio-project-runtime-node';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import type { Connection } from './workflow-auth-client';
import { sanitizeProjectEnvironment } from './workflow-auth-client';
import type { Project } from './workflow-types';
import type { BackgroundBotCredentialAccess, WebReady, WebSession, WebSessionExit } from './workflow-cli-types';
import type { StudioUserSettings } from './user-settings';
import { nodeRuntimeEnvironment, type NodeRuntime } from './node-runtime';
import { parseBotCredentialAction, type BotCredentialAction, type BotCredentialResult } from './bot-credential-vault';
import { botCredentialScopedOperations, botCredentialUseOperations } from './bot-credential-operations';
import type { ProjectProcessManager } from './workflow-process-client';
import type { ProjectProcessSources } from './workflow-process-ipc';

export interface StudioControlConfiguration { mcpServer?: string; url: string; token: string }

function hostAuthentication(connection: Connection | undefined, ai: Connection | undefined) {
  return { connection: connection ? { serverUrl: connection.serverUrl, accessToken: connection.accessToken } : null,
    ...(ai ? { systemAiConnection: { serverUrl: ai.serverUrl, accessToken: ai.accessToken } } : {}) };
}

export async function resolveProjectCli(projectDir: string, signal?: AbortSignal): Promise<{ entry: string; version: string; studio?: true; revision?: string }> {
  const directory = await realpath(projectDir);
  if (await followsStudio(directory)) return waitForStudioRuntime(signal);
  let manifestPath: string | undefined;
  // Node caches resolved package symlinks across pnpm reinstalls in a long-lived host.
  for (const modules of createRequire(path.join(directory, 'package.json')).resolve.paths('@steamharness/cli') ?? []) {
    try { manifestPath = await realpath(path.join(modules, '@steamharness/cli/package.json')); break; }
    catch (error) { if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) { throw error; } }
  }
  if (!manifestPath) { throw new Error(t("The project has no @steamharness/cli installed. Install project dependencies first: {0}", directory)); }
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.['steamharness'];
  if (manifest.name !== '@steamharness/cli' || typeof bin !== 'string') { throw new Error('The project CLI has no steamharness executable.'); }
  const entry = await realpath(path.resolve(path.dirname(manifestPath), bin)).catch(() => { throw new Error(t("Project CLI is not built: {0}", manifestPath)); });
  return { entry, version: manifest.version };
}

export function createProjectCliEnvironment(base: NodeJS.ProcessEnv = process.env, studioControl?: StudioControlConfiguration, runtime?: NodeRuntime, authRoot?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = sanitizeProjectEnvironment(runtime ? nodeRuntimeEnvironment(runtime, base) : base);
  delete env.STEAMHARNESS_STUDIO_RUNTIME;
  if (!runtime) env.ELECTRON_RUN_AS_NODE = '1';
  for (const key of ['TSX_TSCONFIG_PATH', 'STEAMHARNESS_LOCAL_HARNESS_ROOT', 'STEAMHARNESS_LOCAL_SHARED_ROOT', 'STEAMHARNESS_LOCAL_SOURCE_MODE',
    'STEAMHARNESS_DEVELOPER_ASSISTANT_HOST', 'STEAMHARNESS_DEVELOPER_ASSISTANT_WORKDIR', 'STEAMHARNESS_DEVELOPER_ASSISTANT_WORKSPACE_MANIFEST',
    'STEAMHARNESS_AI_SERVER_URL', 'STEAMHARNESS_AI_API_KEY', 'STEAMHARNESS_LLM_SERVER_URL', 'STEAMHARNESS_LLM_SERVER_TOKEN',
    'STEAMHARNESS_STUDIO_INTERNAL', 'STEAMHARNESS_STUDIO_INTERNAL_MODULE', 'STEAMHARNESS_STUDIO_INTERNAL_SERVER_URL',
    'STEAMHARNESS_STUDIO_CONTROL_MCP_SERVER', 'STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL', 'STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN',
    'STEAMHARNESS_STUDIO_CONTROL_PERMISSION_POLICY',
    'STEAMHARNESS_DESKTOP_CONTROL_MCP_SERVER', 'STEAMHARNESS_DESKTOP_CONTROL_PROXY_URL', 'STEAMHARNESS_DESKTOP_CONTROL_PROXY_TOKEN',
    'STEAMHARNESS_DEVELOPER_ASSISTANT_HOST_BRIDGE_URL', 'STEAMHARNESS_DEVELOPER_ASSISTANT_HOST_BRIDGE_TOKEN']) { delete env[key]; }
  // Old project CLIs/Core may read the desktop and CLI auth files even when
  // the host explicitly sends no account. Point both at host-owned paths.
  if (authRoot) {
    env.STEAMHARNESS_CLI_AUTH_DIR = path.join(authRoot, 'cli');
    env.STEAMHARNESS_DESKTOP_CONFIG_DIR = path.join(authRoot, 'desktop');
  }
  if (studioControl) {
    if (studioControl.mcpServer) { env.STEAMHARNESS_STUDIO_CONTROL_MCP_SERVER = studioControl.mcpServer; }
    env.STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL = studioControl.url;
    env.STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN = studioControl.token;
  }
  return env;
}

function environment(studio: boolean | undefined, studioControl?: StudioControlConfiguration, runtime?: NodeRuntime, authRoot?: string): NodeJS.ProcessEnv {
  const env = createProjectCliEnvironment(process.env, studioControl, runtime, authRoot);
  if (studio) env.STEAMHARNESS_STUDIO_RUNTIME = '1';
  return env;
}

export async function inspectProjectCli(projectDir: string, nodePath: string, signal?: AbortSignal, assistantProjectDir?: string, assistant?: Project['assistant'], locale = 'en', validationDetails = false, runtime?: NodeRuntime, authRoot?: string): Promise<{ projects: Omit<Project, 'uri'>[]; errors: string[] }> {
  const { entry, studio } = await resolveProjectCli(projectDir, signal);
  signal?.throwIfAborted();
  const cwd = assistantProjectDir ? childProcessWorkingDirectory(projectDir) : projectDir;
  return new Promise((resolve, reject) => {
    const child = spawn(nodePath, [entry, '--locale', locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en', 'web', projectDir, '--inspect', '--json', '--no-open', ...(assistantProjectDir ? ['--host-stdio'] : [])], { cwd, env: environment(studio, undefined, runtime, authRoot), shell: false, stdio: ['pipe', 'pipe', 'pipe'], signal });
    child.stdin.on('error', () => undefined);
    child.stdin.end(assistantProjectDir ? `${JSON.stringify({ type: 'configure', surface: 'assistant', assistantProjectDir,
      assistant: assistant ?? { workdir: projectDir, roots: [{ uri: `file://${projectDir}`, folderPath: projectDir, name: path.basename(projectDir) }] } })}\n` : undefined);
    let stdout = '', stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('error', reject); child.stderr.on('error', reject);
    child.stdout.on('data', chunk => { stdout += chunk; if (stdout.length > 2_000_000) { child.kill('SIGKILL'); } });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8_000); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', async code => {
      clearTimeout(timer);
      try {
        if (code !== 0) { throw new Error(stderr.trim() || `Project CLI exited (${code}).`); }
        const result = JSON.parse(stdout);
        if (!Array.isArray(result.projects) || !Array.isArray(result.errors)) { throw new Error('Invalid project CLI inspection response.'); }
        if (assistantProjectDir && result.assistantProtocolVersion !== 1) {
          throw new Error(t("The standalone steamharness assistant CLI is incompatible. Update its @steamharness/cli."));
        }
        if (validationDetails && result.errors.some((error: unknown) => typeof error === 'string' && /script validation failed/.test(error))) {
          // Older published CLIs omit Core's structured violations from web inspection.
          const args = [entry, '--locale', locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en', 'structure', projectDir];
          const diagnostic = await promisify(execFile)(nodePath, args, { cwd, env: environment(studio, undefined, runtime, authRoot), signal,
            timeout: 30_000, maxBuffer: 2_000_000, windowsHide: true }).catch((error: Error & { stdout?: string }) => ({ stdout: error.stdout ?? '' }));
          signal?.throwIfAborted();
          try {
            const report = JSON.parse(diagnostic.stdout);
            const violations = report.diagnostics?.error?.metadata?.violations ?? report.diagnostics?.violations ?? [];
            const details = violations.map((violation: { message?: string }) => violation.message).filter((message: unknown): message is string => typeof message === 'string');
            for (const detail of new Set<string>(details)) { if (!result.errors.some((error: string) => error.includes(detail))) { result.errors.push(detail); } }
          } catch { /* Preserve the original inspection error if no structured diagnostics are available. */ }
        }
        resolve({ ...result, projects: result.projects.map((project: Omit<Project, 'uri'>) => ({ ...project, folderPath: path.resolve(assistantProjectDir ?? projectDir) })) });
      } catch (error) { reject(error); }
    });
  });
}

export async function startProjectCli(options: {
  followRuntimeChanges?: boolean;
  projectDir: string; dataDir: string; nodePath: string; theme: 'dark' | 'light'; locale?: string; port?: number;
  surface: 'editor' | 'assistant'; platform?: boolean; assistant?: Project['assistant']; signal?: AbortSignal;
  authRoot?: string;
  folderBot?: Project['folderBot'];
  localBotArtifactLabel?: string;
  noticeProject?: Omit<import('./notification-store').RunSource, 'scope'>;
  botCredentials?(entryId: string, label: string, action: BotCredentialAction, signal: AbortSignal): Promise<BotCredentialResult>;
  botCredentialPreviewKey?: string;
  backgroundBotCredentials?: BackgroundBotCredentialAccess;
  workflowScheduleKey?: string;
  projectRoute?: ProjectRoute;
  assistantProjectDir?: string;
  expectedProjectId?: string;
  webAppEntries?: import("@steamharness/project-manifest").ProjectEntry[];
  entryId: string;
  resourceProjects?: string[];
  studioControl?: StudioControlConfiguration;
  userSettings?: StudioUserSettings;
  runtime?: NodeRuntime;
  managed?: { manager: ProjectProcessManager; key: string; sources: ProjectProcessSources; release: boolean; interactiveBoards?: boolean; entries: readonly { entryId: string }[] };
  windowFocus?: { focused(): boolean; onDidFocus(listener: () => void): () => void };
}): Promise<WebSession> {
  const { entry, version, studio, revision } = await resolveProjectCli(options.projectDir, options.signal);
  options.signal?.throwIfAborted();
  const authentication = hostAuthentication(undefined, undefined);
  const args = [entry, '--locale', options.locale?.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en', 'web', options.projectDir, '--entry', options.entryId, '--port', String(options.port ?? 0), '--no-open', '--json', '--theme', options.theme, '--host-stdio', '--host-account', path.basename(options.dataDir), ...(options.folderBot ? ['--folder-context'] : [])];
  const env = { ...environment(studio, options.studioControl, options.runtime, options.authRoot), STEAMHARNESS_WEB_HOST: 'studio' };
  const managed = options.managed;
  const cwd = options.assistant ? childProcessWorkingDirectory(options.projectDir) : options.projectDir;
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const entryData = (entryId: string) => runtimeDataDirectory(options.dataDir,
    { id: options.expectedProjectId!, entryId, assistant: options.assistant }, options.folderBot?.id);
  // Drop the trailing entries/<id>. Retain only the instance ID or workspace hash, never the working directory.
  const noticeSource = options.noticeProject && options.expectedProjectId ? {
    ...options.noticeProject,
    scope: runNoticeScope(options.dataDir, options.expectedProjectId, options.entryId, options.folderBot ? { instanceId: options.folderBot.id }
      : options.assistant && options.assistant.storageScope !== 'managed-project' ? { workdir: options.assistant.workdir } : undefined),
  } : undefined;
  const activityRoots = !managed ? [] : managed.entries.map(({ entryId }) => path.join(entryData(entryId), 'activity'));
  const transport = managed && await managed.manager.launch({ key: digest(JSON.stringify([managed.key, entry, version, ...(revision ? [revision] : [])])), command: options.nodePath,
    args, env, directory: cwd, entryId: options.entryId, projectId: options.expectedProjectId, sources: managed.sources, activityRoots, noticeSource,
    interactiveBoards: managed.interactiveBoards,
    controlUnavailable: options.studioControl && t('Open the project in Studio to use Studio Control.') },
    options.signal ?? new AbortController().signal, options.windowFocus?.focused() === true);
  const child: ChildProcess | NonNullable<typeof transport> = transport || spawn(options.nodePath, args,
    { cwd, env, shell: false, stdio: ['pipe', 'pipe', 'pipe'], signal: options.signal });
  const events = new EventEmitter();
  const secrets = new Set([options.studioControl?.token, options.workflowScheduleKey, options.botCredentialPreviewKey].filter((token): token is string => !!token));
  const rememberModels = (settings?: StudioUserSettings) => { for (const model of settings?.agent.models ?? []) if (model.source === 'third-party') secrets.add(model.apiKey); };
  rememberModels(options.userSettings);
  const cleanError = (message: string): string => { for (const token of secrets) { message = message.replaceAll(token, '[redacted]'); } return message; };
  let finishClose!: () => void;
  const closed = new Promise<void>(resolve => { finishClose = resolve; });
  let retire!: () => void;
  const retired = transport ? new Promise<void>(resolve => { retire = resolve; }) : undefined;
  transport?.once('retired', retire);
  const activeRuns = !transport && !options.workflowScheduleKey
    ? new ActiveRuns(options.dataDir, options.expectedProjectId, options.projectDir, noticeSource) : undefined;
  let closing = false, finished = false, buffer = '', stderr = '';
  const credentialRequests = new Map<string, AbortController>();
  const cancelCredentials = () => { for (const request of credentialRequests.values()) request.abort(); credentialRequests.clear(); };
  let webAppFailure: { reason: WebAppFailureReason; isCurrent(): boolean } | undefined;
  let activeWebApp: { entryId: string; connection?: Connection; serverUrl?: string } | undefined;
  let webAppLoginBinding: WebAppSession['binding'] | undefined;
  let webAppConfigurations: NonNullable<WebReady['webAppConfigurations']> = {};
  let webAppEpoch = 0, webAppAbort: AbortController | undefined;
  let webAppSessions: WebAppSession[] = [];
  const clearWebApps = () => { ++webAppEpoch; webAppFailure = undefined; webAppAbort?.abort(); const sessions = webAppSessions; webAppSessions = []; for (const session of sessions) void Promise.resolve(session.dispose()).catch(() => undefined); };
  const refreshWebApps = async (entryId?: string, connection?: Connection, interactive = false, serverUrl?: string) => {
    const retryBinding = interactive ? webAppLoginBinding : undefined;
    webAppLoginBinding = retryBinding;
    clearWebApps();
    if (closing || finished) return;
    // Keep the sign-in action usable while an external authorization is pending.
    if (!retryBinding) child.stdin?.write(`${JSON.stringify({ type: 'web-apps', webApps: {} })}\n`);
    const entry = options.webAppEntries?.find(entry => entry.entryId === entryId);
    if ((!connection && !serverUrl) || !options.expectedProjectId || !entry?.webApp) return;
    const epoch = webAppEpoch, abort = webAppAbort = new AbortController();
    const sessions: WebAppSession[] = [];
    try {
      const bindings: Record<string, unknown> = {};
      const session = await openWebApp({ projectId: options.expectedProjectId, entryId: entry.entryId, service: entry.webApp.service, configuration: webAppConfigurations[entry.entryId], connection, serverUrl, interactive, signal: abort.signal });
      sessions.push(session); bindings[entry.entryId] = session.binding;
      if (closing || finished || epoch !== webAppEpoch) { for (const session of sessions) void Promise.resolve(session.dispose()).catch(() => undefined); return; }
      if (session.binding.login && readyWebAppLoginVersion !== 1) throw new Error('Update the project CLI to use Web application sign-in actions.');
      webAppLoginBinding = session.binding.login ? session.binding : undefined;
      webAppSessions = sessions;
      child.stdin?.write(`${JSON.stringify({ type: 'web-apps', webApps: bindings })}\n`);
    } catch (error) {
      for (const session of sessions) void Promise.resolve(session.dispose()).catch(() => undefined);
      if (!abort.signal.aborted) {
        if (retryBinding) {
          webAppLoginBinding = retryBinding;
        }
        webAppFailure = { reason: webAppFailureReason(error), isCurrent: () => webAppEpoch === epoch };
        events.emit('web-app-error', webAppFailure.reason, webAppFailure.isCurrent);
      }
    }
  };
  let readyWebAppLoginVersion: number | undefined;
  let exit: WebSessionExit | undefined;
  const diagnostics = () => cleanError(stderr).slice(-8_000).trim();
  let resourceProjectsKey = JSON.stringify(options.resourceProjects ?? []);
  let connectionKey = JSON.stringify(authentication);
  let userSettingsKey = JSON.stringify(options.userSettings);
  let force: ReturnType<typeof setTimeout> | undefined;
  const close = (): Promise<void> => {
    if (!closing && !finished) {
      closing = true; clearWebApps(); cancelCredentials();
      child.stdin?.end(`${JSON.stringify({ type: 'close' })}\n`);
      force = setTimeout(() => child.kill('SIGKILL'), 5_000);
      force.unref();
    }
    return closed;
  };
  child.stdin?.on('error', () => undefined);
  child.stdout?.on('error', () => undefined);
  child.stderr?.on('error', () => undefined);
  child.stdout?.setEncoding('utf8'); child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', chunk => {
    // Keep enough context to redact a credential spanning a chunk/tail boundary.
    const overlap = Math.max(0, ...[...secrets].map(token => token.length));
    stderr = (stderr + chunk).slice(-8_000 - overlap);
  });
  child.once('close', (code, signal) => {
    if(!closing && !options.signal?.aborted) activeRuns?.interrupted();
    finished = true; clearWebApps(); cancelCredentials(); clearTimeout(force); exit = { code, signal, stderr: diagnostics() };
    events.emit('exit', exit); finishClose();
  });
  try {
    const ready = await new Promise<WebReady>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('SteamHarness Web startup timed out.')); }, 45_000);
      const settle = (error?: Error, message?: WebReady) => {
        clearTimeout(timer); child.off('error', failed); child.off('close', exited); child.stdout?.off('data', received);
        if (error) { reject(error); } else { resolve(message!); }
      };
      const failed = (error: Error) => settle(new Error(cleanError(error.message)));
      const exited = (code: number | null, signal: NodeJS.Signals | null) => failed(new Error(/Unknown web argument: --host-account/i.test(diagnostics())
        ? t("The project CLI does not support the current VS Code Web protocol. Update the project's @steamharness/cli.")
        : `SteamHarness Web exited (code=${code}, signal=${signal}).${diagnostics() ? `\n${diagnostics()}` : ''}`));
      const received = (chunk: string) => {
        buffer += chunk;
        if (buffer.length > 2_000_000) { child.kill('SIGKILL'); failed(new Error('SteamHarness Web startup output is too large.')); return; }
        let newline: number;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
          if (!line.startsWith('{')) { continue; }
          try {
            const message = JSON.parse(line) as WebReady;
            if (message.type !== 'ready') { continue; }
            const url = new URL(message.url);
            if (options.folderBot && message.folderBotProtocolVersion !== 1) throw new Error('Update the project CLI and SDK to run a local folder Bot.');
            if (options.folderBot?.profileRecord && message.folderBotProfileVersion !== 1) throw new Error(t('Update the project CLI and SDK to use this folder Bot profile.'));
            if (message.localStorageVersion !== 2) {
              throw new Error(t("The project CLI does not support the current VS Code Web protocol. Update the project's @steamharness/cli."));
            }
            if (message.protocolVersion !== 1 || message.hostProtocolVersion !== 1 || message.accountProtocolVersion !== 1 || message.entriesProtocolVersion !== 1 || (options.assistant && message.assistantProtocolVersion !== 1) || (options.expectedProjectId && message.project?.id !== options.expectedProjectId) || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || (!transport && url.pathname !== `/entries/${options.entryId}/`) || !message.project?.entries?.some(entry => entry.entryId === options.entryId) || !/^#session=[a-f0-9]{64}$/.test(url.hash)) {
              throw new Error(t("The project CLI does not support the current VS Code Web protocol. Update the project's @steamharness/cli."));
            }
            url.pathname = `/entries/${options.entryId}/`;
            settle(undefined, { ...message, installedCliVersion: version, url: url.href }); return;
          } catch (error) { failed(error instanceof Error ? error : new Error(String(error))); return; }
        }
      };
      child.once('error', failed); child.once('close', exited); child.stdout?.on('data', received);
      child.stdin?.write(`${JSON.stringify({ type: 'configure', surface: options.surface, platform: options.platform === true, ...authentication, userSettings: options.userSettings, assistant: options.assistant, assistantProjectDir: options.assistantProjectDir, folderBot: options.folderBot && { ...options.folderBot, projectId: options.expectedProjectId }, resourceProjects: options.resourceProjects ?? [],
        ...(options.localBotArtifactLabel && { localBotArtifacts: true, localBotArtifactLabel: options.localBotArtifactLabel }),
        ...(options.botCredentialPreviewKey && { botCredentialPreviewKey: options.botCredentialPreviewKey }),
        ...(options.botCredentials && { ...(options.backgroundBotCredentials ? { backgroundBotCredentials: true } : { localBotCredentials: true }), localBotCredentialStructured: true, localBotCredentialUse: true,
          localBotCredentialConversationApproval: true, localBotCredentialPermissionPolicy: true, botCredentialUseOperations,
          botCredentialScopedOperations: options.backgroundBotCredentials ? botCredentialScopedOperations.filter(operation => !operation.requiresTool) : botCredentialScopedOperations }), workflowScheduleKey: options.workflowScheduleKey })}\n`);
    });
    webAppConfigurations = ready.webAppConfigurations ?? {};
    if (revision && options.followRuntimeChanges && ready.studioRuntimeRefreshVersion === 1) {
      const stop = watchStudioRuntime(revision, async signal => {
        if (!await followsStudio(options.projectDir)) return false;
        const check = await inspectProjectCli(options.projectDir, options.nodePath, signal, undefined, undefined,
          options.locale, false, options.runtime, options.authRoot);
        return !check.errors.length && ready.project.entries.every(entry =>
          check.projects.some(item => item.id === ready.project.id && item.entryId === entry.entryId));
      }, () => {
        if (!finished && !closing && !credentialRequests.size && child.stdin?.writable) {
          child.stdin.write(JSON.stringify({ type: 'studio-runtime-refresh' }) + '\n');
        }
      });
      void closed.then(stop);
    }
    readyWebAppLoginVersion = ready.webAppLoginProtocolVersion;
    child.stdout?.resume();
    child.on('error', () => void close());
    // The browser session URL does not grant access to private trace details.
    const pendingGit = new Map<string, (reply?: unknown) => void>();
    const pendingTrace = new Map<string, (request?: unknown) => void>();
    const pendingTurns = new Map<string, (value?: unknown, failed?: boolean) => void>();
    const projectCalls = ready.projectCallProtocolVersion === PROJECT_CALL_PROTOCOL && options.surface === 'editor' && !options.folderBot && !options.assistant
      ? projectChannel<ProjectInvocation,unknown>('project-dispatch',frame=>{
        if (closing || finished || !child.stdin?.writable) throw projectError('PROJECT_HOST_UNAVAILABLE');
        child.stdin.write(JSON.stringify(frame)+'\n');
      },options.projectRoute ?? (async()=>{ throw projectError('PROJECT_DEPENDENCY_UNBOUND'); })) : undefined;
    if (projectCalls) void closed.then(()=>projectCalls.close());
    if (ready.studioBotGitVersion === 1 || ready.studioNotificationProtocolVersion===1 || projectCalls || ready.hostConversationProtocolVersion === 1 || ready.traceModelRequestProtocolVersion === 1 || ready.webAppConfigurationProtocolVersion === 1 || ready.webAppLoginProtocolVersion === 1 || ready.botCredentialProtocolVersion === 1) {
      const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
      lines.on('line', line => {
        if (!line.startsWith('{')) return;
        try {
          const reply = JSON.parse(line);
          if (projectCalls?.handle(reply)) return;
          if (reply.type==='studio-run-state' && ready.studioNotificationProtocolVersion===1) {
            if (!options.workflowScheduleKey && !finished && !options.signal?.aborted) {
              activeRuns?.observe(reply);
              recordRun(options.dataDir, options.expectedProjectId ?? ready.project.id, options.projectDir, reply, noticeSource);
            }
            return;
          }
          if (ready.botCredentialProtocolVersion === 1 && options.botCredentials && (reply.type === 'bot-credential-request' || reply.type === 'bot-credential-cancel')) {
            if (closing || finished || typeof reply.id !== 'string' || !/^[a-f0-9-]{36}$/.test(reply.id)) return;
            if (reply.type === 'bot-credential-cancel') { credentialRequests.get(reply.id)?.abort(); return; }
            if (credentialRequests.has(reply.id)) return;
            const respond = (result: BotCredentialResult) => {
              const status = typeof result === 'string' ? result : reply.action === 'capture' && ready.botCredentialCaptureReceiptVersion !== 1 ? result.status : undefined;
              if (!closing && !finished && child.stdin?.writable) child.stdin.write(`${JSON.stringify({ type: 'bot-credential-result', id: reply.id, ...(status === undefined ? { result } : { status }) })}\n`);
            };
            const entry = ready.project.entries.find(entry => entry.entryId === reply.entryId && entry.type === 'bot');
            const background = options.backgroundBotCredentials;
            const { turn, ...payload } = reply;
            const action = parseBotCredentialAction(background ? payload : reply);
            if (!entry || !action || (options.assistant || options.folderBot || background) && entry.entryId !== options.entryId) { respond('unavailable'); return; }
            if (options.botCredentialPreviewKey && ready.botCredentialPreviewVersion !== 1) { respond('unavailable'); return; }
            const use = action.action === 'use' && action.use;
            if (background && use && use.connector === 'host'
              && botCredentialScopedOperations.some(operation => operation.id === use.operation && operation.requiresTool)) { respond('unavailable'); return; }
            let job: AbortSignal | undefined;
            if (background) {
              const uuid = (value: unknown): value is string => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
              if (action.action === 'manage' || !turn || typeof turn !== 'object' || Array.isArray(turn)
                || Object.keys(turn).some(key => key !== 'conversationId' && key !== 'requestId') || !uuid(turn.conversationId) || !uuid(turn.requestId)
                || background.signal.aborted || !(job = background.turnSignal(turn.conversationId, turn.requestId)) || job.aborted) { respond('unavailable'); return; }
            }
            const request = new AbortController(); credentialRequests.set(reply.id, request);
            const signal = background && job ? AbortSignal.any([request.signal, background.signal, job]) : request.signal;
            const revoke = () => {
              if (request.signal.aborted) return;
              request.abort();
              respond('unavailable');
            };
            signal.addEventListener('abort', revoke, { once: true });
            const label = options.assistant || options.folderBot ? options.localBotArtifactLabel ?? entry.name : `${ready.project.name} / ${entry.name}`;
            const handle = options.botCredentials;
            void Promise.resolve().then(() => { signal.throwIfAborted(); return handle(entry.entryId, label, action, signal); }).then(status => {
              if (!request.signal.aborted) respond(status);
            }, () => { if (!request.signal.aborted) respond('unavailable'); }).finally(() => {
              signal.removeEventListener('abort', revoke);
              credentialRequests.delete(reply.id);
            });
            return;
          }
          if (reply.type === 'studio-bot-git') pendingGit.get(reply.requestId)?.(reply.value);
          if (reply.type === 'host-turn') pendingTurns.get(reply.requestId)?.(reply.value, reply.failed === true);
          if (reply.type === 'trace-model-request') pendingTrace.get(reply.requestId)?.(reply.request);
          if (ready.webAppLoginProtocolVersion === 1 && reply.type === 'web-app-login' && reply.entryId === activeWebApp?.entryId) {
            const selected = JSON.stringify(webAppConfigurations[reply.entryId]);
            if (JSON.stringify(reply.configuration) !== selected) return;
            const active = activeWebApp;
            events.emit('web-app-login', reply.entryId, () => !closing && !finished && active === activeWebApp && JSON.stringify(webAppConfigurations[reply.entryId]) === selected);
          }
          if (ready.webAppConfigurationProtocolVersion === 1 && reply.type === 'web-app-configuration' && options.webAppEntries?.some(entry => entry.entryId === reply.entryId)) {
            if (JSON.stringify(webAppConfigurations[reply.entryId]) === JSON.stringify(reply.configuration)) return;
            webAppConfigurations = { ...webAppConfigurations, [reply.entryId]: reply.configuration };
            if (activeWebApp?.entryId === reply.entryId && activeWebApp) {
              void refreshWebApps(activeWebApp.entryId, activeWebApp.connection, false, activeWebApp.serverUrl);
            }
          }
        } catch { /* Other CLI output is not a trace reply. */ }
      });
      child.once('close', () => {
        lines.close();
        for (const settle of pendingTurns.values()) settle(undefined, true);
        for (const settle of pendingTrace.values()) settle();
        for (const settle of pendingGit.values()) settle();
      });
    }
    const focus = !transport ? undefined : () => {
      if (!closing && !finished && child.stdin?.writable) child.stdin.write(`${JSON.stringify({ type: 'focus' })}\n`);
    };
    if (focus && options.windowFocus) {
      if (options.windowFocus.focused()) focus();
      const stopFocus = options.windowFocus.onDidFocus(focus);
      void closed.then(stopFocus);
    }
    return { ready, closed, close, retired, focus, workflowScheduleKey: transport?.getScheduleKey() ?? options.workflowScheduleKey,
      dispatchProject: projectCalls?.request,
      botCredentialPreviewKey: ready.botCredentialPreviewVersion === 1 ? options.botCredentialPreviewKey : undefined,
      gitCommand: ready.studioBotGitVersion !== 1 ? undefined : (entryId, input) => new Promise(resolve => {
        if (closing || finished || !child.stdin?.writable) { resolve(undefined); return; }
        const requestId = globalThis.crypto.randomUUID();
        const settle = (value?: unknown) => { clearTimeout(timer); pendingGit.delete(requestId); resolve(value); };
        const timer = setTimeout(settle, 115_000);
        pendingGit.set(requestId, settle);
        child.stdin.write(JSON.stringify({ type: 'studio-bot-git', requestId, entryId, input }) + '\n', error => { if (error) settle(); });
      }),
      hostTurn: ready.hostConversationProtocolVersion !== 1 ? undefined : (entryId, input) => new Promise((resolve,reject) => {
        const id = globalThis.crypto.randomUUID(), line = JSON.stringify({ type:'host-turn', requestId:id, entryId, input });
        if (line.length > 256_000 || closing || finished || !child.stdin?.writable) { reject(new Error('Background conversation unavailable.')); return; }
        const settle = (value?: unknown, failed = false) => { clearTimeout(timer); pendingTurns.delete(id); if (failed) reject(new Error('Background conversation unavailable.')); else resolve(value); };
        const timer = setTimeout(() => settle(undefined,true), 30_000);
        pendingTurns.set(id,settle); child.stdin.write(line+'\n', error => { if (error) settle(undefined,true); });
      }),
      readModelRequest: ready.traceModelRequestProtocolVersion !== 1 ? undefined : (entryId, target) => new Promise(resolve => {
        if (closing || finished || !child.stdin?.writable) { resolve(undefined); return; }
        const requestId = globalThis.crypto.randomUUID();
        const settle = (request?: unknown) => { clearTimeout(timer); pendingTrace.delete(requestId); resolve(request); };
        const timer = setTimeout(settle, 10_000);
        pendingTrace.set(requestId, settle);
        child.stdin.write(`${JSON.stringify({ ...target, type: 'trace-model-request', requestId, entryId })}\n`, error => { if (error) settle(); });
      }),
      updateUserSettings: settings => {
        if (closing || finished || ready.userSettingsProtocolVersion !== 1) { return; }
        // A managed CLI can retain settings after a workbench disconnects and accept updates from other leases.
        // Its runtime deduplicates settings against the snapshot it actually holds.
        if (!transport) {
          const key = JSON.stringify(settings);
          if (key === userSettingsKey) { return; }
          userSettingsKey = key;
        }
        rememberModels(settings);
        child.stdin?.write(`${JSON.stringify({ type: 'user-settings', userSettings: settings })}\n`);
      },
      updateAuth: (connection, ai) => {
        if (ai && ready.systemAiConnectionProtocolVersion !== 2) throw new Error(t('Update the project CLI to connect to System AI.'));
        if (connection) secrets.add(connection.accessToken);
        if (ai) secrets.add(ai.accessToken);
        const authentication = hostAuthentication(connection, ai);
        const key = JSON.stringify(authentication);
        if (key === connectionKey) { return; }
        connectionKey = key;
        if (!closing && !finished) child.stdin?.write(`${JSON.stringify({ type: 'auth', ...authentication })}\n`);
      },
      updateResourceProjects: resourceProjects => {
        if (closing || finished) return;
        const key = JSON.stringify(resourceProjects);
        if (key === resourceProjectsKey) return;
        resourceProjectsKey = key;
        child.stdin?.write(`${JSON.stringify({ type: 'resource-projects', resourceProjects })}\n`);
      },
      connectWebApp: (entryId, connection, request) => {
        if (ready.webAppProtocolVersion !== 1) throw new Error(t('Update the project CLI to open the hosted Web App.'));
        if (connection) secrets.add(connection.accessToken);
        activeWebApp = entryId ? { entryId, connection, serverUrl: request?.serverUrl ?? connection?.serverUrl } : undefined;
        return refreshWebApps(entryId, connection, request?.interactive ?? true, activeWebApp?.serverUrl);
      },
      onWebAppLogin: callback => { events.on('web-app-login', callback); return { dispose: () => events.off('web-app-login', callback) }; },
      onWebAppError: callback => {
        events.on('web-app-error', callback);
        const failure = webAppFailure;
        if (failure) queueMicrotask(() => {
          if (failure.isCurrent() && events.listeners('web-app-error').includes(callback)) callback(failure.reason, failure.isCurrent);
        });
        return { dispose: () => events.off('web-app-error', callback) };
      },
      onExit: callback => { events.on('exit', callback); if (finished) { queueMicrotask(() => { if (events.listeners('exit').includes(callback)) callback(exit); }); } return { dispose: () => events.off('exit', callback) }; },
    };
  } catch (error) { await close(); throw error; }
}

/** Configuration RPC uses the project's installed CLI, without a running Web session. */
export async function requestProjectCliConfiguration(projectDir: string, nodePath: string, call: Record<string, unknown>, signal: AbortSignal, connection?: Connection, entryId?: string, runtime?: NodeRuntime, authRoot?: string, accountKey = 'local'): Promise<unknown> {
  const { entry, studio } = await resolveProjectCli(projectDir, signal);
  return new Promise((resolve,reject)=>{
    const child=spawn(nodePath,[entry,'configuration',projectDir,...(entryId?['--entry',entryId]:[])],{cwd:projectDir,env:{ ...environment(studio,undefined,runtime,authRoot), STEAMHARNESS_LOCAL_ACCOUNT_KEY: accountKey },shell:false,stdio:['pipe','pipe','pipe'],signal});
    let stdout='',stderr='';
    const timeout=setTimeout(()=>child.kill('SIGKILL'),30_000);
    child.stdin.on('error',()=>undefined); child.stdin.end(JSON.stringify({call,connection:connection?{serverUrl:connection.serverUrl,accessToken:connection.accessToken}:null}));
    child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
    child.stdout.on('data',text=>{stdout+=text;if(stdout.length>4*1024*1024)child.kill('SIGKILL');});
    child.stderr.on('data',text=>{stderr=(stderr+text).slice(-2000);});
    child.on('error',error=>{clearTimeout(timeout);reject(error);});
    child.on('close',()=>{clearTimeout(timeout);try{const result=JSON.parse(stdout);if(result.ok)resolve(result.value);else reject(Object.assign(new Error(result.error?.message||'Configuration request failed.'),{code:result.error?.code}));}catch(error){reject(new Error(stderr||'Invalid configuration response.'));}});
  });
}

/** Build through the project CLI so desktop and command-line distribution use one contract. */
export async function prepareProjectDistributionCli(directory: string, nodePath: string, snapshot: boolean, signal: AbortSignal, progress: (message: string) => void, runtime?: NodeRuntime, entryId?: string, authRoot?: string): Promise<{ directory: string; mode: 'source' | 'release'; buildId?: string; entries?: string[] }> {
  const cli = await resolveProjectCli(directory, signal);
  return new Promise((resolve, reject) => {
    const child = spawn(nodePath, [cli.entry, '--locale', currentLocale(), 'release', directory, '--json', snapshot ? '--snapshot' : '--inspect', ...(snapshot && entryId ? ['--entry', entryId] : [])], { cwd: directory, env: environment(cli.studio, undefined, runtime, authRoot), shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], signal });
    let output = '', error = '';
    child.stdout.on('data', bytes => { output += bytes; if (output.length > 2_000_000) child.kill(); });
    child.stderr.on('data', bytes => { error = (error + bytes).slice(-12_000); progress(String(bytes).trim()); });
    child.once('error', reject);
    child.once('close', code => {
      try {
        if (code !== 0) throw new Error(error || `Release CLI exited (${code}).`);
        const value = JSON.parse(output);
        if (typeof value.directory !== 'string' || !path.isAbsolute(value.directory)) throw new Error('Invalid release CLI result.');
        resolve({ ...value, mode: snapshot ? 'release' : value.mode });
      } catch (failure) { reject(failure); }
    });
  });
}
