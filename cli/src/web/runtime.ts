import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { copyFile, link, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { localEntryDirectory, localProjectDirectory, localAccountDirectory, prepareLocalDirectory, resolveProjectDeclarationEntrySync } from '@steamharness/project-manifest/node';
import path from 'node:path';
import type { LLMBotModelRequestSnapshot, UserSettings } from 'steamharness';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { STEAMHARNESS_RUNTIME_LOCALE_ENV, createLocalProjectConfigurationStore, createServerProjectFileStore, type ProjectConfigurationSnapshot } from 'steamharness';
import { createLocalRuntimePersistence, type RuntimePersistence } from 'steamharness/runtime-storage';
import { locale } from './localization';
import { redactProjectData, type Runtime, type Report, type Project, type Attachment } from './workflow-types';

import type { AgentSessionCommand, AgentSessionReceipt } from 'steamharness/agent';
import { createSecretStreamRedactor } from './runtime-log';
import { KANBAN_FILE_BRIDGE_REQUEST_TIMEOUT_MS, validateBoardOperation, validateBotOperation, validateRunOperation } from '@steamharness/kanban-project';
import type { AggregateEntryCall } from './entry-conversations';
import { CLI_VERSION } from '../version';
import type { FolderBotHost } from './host-config';
import { childProcessWorkingDirectory, runtimeDataDirectory } from './project-data-directory';

// Set by the Studio launcher for its private stdio host, not by page requests.
export const WEB_HOST_ENV = 'STEAMHARNESS_WEB_HOST';

export interface WebConnection {
  serverUrl: string;
  accessToken: string;
  /** Independent private system-AI connection, never used for project APIs. */
  aiServerUrl?: string;
  aiAccessToken?: string;
}

export function cliRoot(): string {
  let directory = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth++) {
    try { if (JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8')).name === '@steamharness/cli') { return directory; } } catch {}
    directory = path.dirname(directory);
  }
  throw new Error('Cannot locate the CLI installation.');
}

export function createWebRuntime(projectDir: string, storageDir: string, connection: () => Partial<WebConnection> | undefined,
  options: { entryId?: string; accountKey?: string; workdir?: string; hostKind?: 'cli-web' | 'studio'; allowSystemAi?: boolean; actor?: () => import('@steamharness/project-access').AccessActor; userSettings?: () => UserSettings | undefined; entryRuntime?(call: AggregateEntryCall): Promise<unknown>; observeEntries?(notify: (entryId:string) => void): () => void; folderBot?: FolderBotHost; persistence?(runtimeDirectory: string): RuntimePersistence | undefined } = {}): Runtime {
  const runtimeHost = { kind: options.hostKind ?? 'cli-web', cliVersion: CLI_VERSION };
  const root = cliRoot();
  const builtWorker = path.join(root, 'dist/web/worker.mjs');
  const worker = existsSync(builtWorker) ? builtWorker : path.join(root, 'src/web/worker.mjs');
  const children = new Set<ChildProcess>();
  const detachedChildren = new Set<ChildProcess>();
  const cancelledChildren = new WeakSet<ChildProcess>();
  const active = new Map<string, ChildProcess>();
  const controls = new Map<string, (command: AgentSessionCommand, scopeId: string, attachments?: unknown[]) => Promise<AgentSessionReceipt>>();
  const runCancellation = new Map<string, AbortController>();
  let disposed = false;
  const terminateWorkerTree = (child: ChildProcess, signal: 'SIGTERM' | 'SIGKILL', includeGroup: boolean) => {
    const pid = child.pid;
    if (!pid) {
      try { child.kill(signal); } catch {}
      return;
    }
    if (process.platform === 'win32') {
      if (signal === 'SIGKILL') {
        const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        killer.on('error', () => undefined);
      }
      try { child.kill(signal); } catch {}
      return;
    }
    if (includeGroup) {
      try { process.kill(-pid, signal); return; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      }
    }
    try { child.kill(signal); } catch {}
  };
  const cancelWorker = (child: ChildProcess) => {
    cancelledChildren.add(child);
    const grouped = detachedChildren.has(child);
    if (child.connected) {
      try { child.send({ type: 'cancel' }, () => undefined); } catch {}
    }
    if (process.platform === 'win32') {
      const softTimer = setTimeout(() => {
        if (children.has(child)) terminateWorkerTree(child, 'SIGKILL', grouped);
      }, child.connected ? 1_500 : 0);
      softTimer.unref();
      child.once('close', () => clearTimeout(softTimer));
      return;
    }
    terminateWorkerTree(child, 'SIGTERM', grouped);
    const forceTimer = setTimeout(() => {
      if (children.has(child)) terminateWorkerTree(child, 'SIGKILL', grouped);
    }, 2_000);
    forceTimer.unref();
    child.once('close', () => clearTimeout(forceTimer));
  };
  const cleanupDetachedOnExit = () => {
    for (const child of detachedChildren) {
      if (child.pid) terminateWorkerTree(child, 'SIGKILL', true);
    }
  };
  process.once('exit', cleanupDetachedOnExit);
  const configurationStores = new Map<string, ReturnType<typeof createLocalProjectConfigurationStore>>();
  const configurations = (entryId = options.entryId) => {
    const key = entryId ?? "default";
    let store = configurationStores.get(key);
    if (!store) { const target = resolveProjectDeclarationEntrySync(projectDir, entryId);
      store = createLocalProjectConfigurationStore(projectDir, { entryId, rootDir: path.join(localEntryDirectory(localAccountDirectory(options.accountKey), target.manifest.projectId, target.registration.entryId), 'configurations'), connection: () => {
      const auth = connection(); return auth?.serverUrl && auth.accessToken ? { serverUrl: auth.serverUrl, accessToken: auth.accessToken } : null;
    }, userSettings: options.userSettings }); configurationStores.set(key, store); }
    return store;
  };
  const invoke = <T>(request: Record<string, unknown>, onEvent?: (event: Record<string, unknown>) => void,
    onModelRequest?: (request: LLMBotModelRequestSnapshot) => void): Promise<T> => new Promise((resolve, reject) => {
    if (disposed) { reject(new Error('Web runtime has stopped.')); return; }
    const auth = connection();
    const actor = options.actor?.() ?? { isSystemAdmin: false };
    const runtimeAuth = options.allowSystemAi === false && auth
      ? { serverUrl: auth.serverUrl, accessToken: auth.accessToken }
      : auth;
    const userSettings = request.userSettings as UserSettings | undefined ?? options.userSettings?.();
    const secrets = [runtimeAuth?.accessToken ?? '', runtimeAuth?.aiAccessToken ?? '', ...(userSettings?.agent.models ?? []).flatMap(model => model.source === 'third-party' ? [model.apiKey] : [])];
    // Workers use the verified page identity, including after logout.
    const env: NodeJS.ProcessEnv = sanitizeWebWorkerEnvironment(process.env);
    if (process.env.STEAMHARNESS_STUDIO_RUNTIME === '1') env.STEAMHARNESS_STUDIO_RUNTIME = '1';
    Object.assign(env, { STEAMHARNESS_RUNTIME_PLATFORM: 'cli',
      [STEAMHARNESS_RUNTIME_LOCALE_ENV]: locale(), STEAMHARNESS_LOCALE: locale(),
      STEAMHARNESS_SERVER_URL: runtimeAuth?.serverUrl ?? '', STEAMHARNESS_SERVER_ADMIN_KEY: runtimeAuth?.accessToken ?? '', STEAMHARNESS_SERVER_TOKEN: '',
      STEAMHARNESS_AI_SERVER_URL: runtimeAuth?.aiServerUrl ?? '', STEAMHARNESS_AI_API_KEY: runtimeAuth?.aiAccessToken ?? '',
      STEAMHARNESS_CLI_AUTH_DIR: path.join(storageDir, 'runtime-auth'),
    });
    delete env.STEAMHARNESS_LLM_SERVER_URL;
    delete env.STEAMHARNESS_LLM_SERVER_TOKEN;
    delete env[WEB_HOST_ENV];
    for (const key of ['TSX_TSCONFIG_PATH', 'STEAMHARNESS_LOCAL_HARNESS_ROOT', 'STEAMHARNESS_LOCAL_SHARED_ROOT', 'STEAMHARNESS_LOCAL_SOURCE_MODE',
      'STEAMHARNESS_DEVELOPER_ASSISTANT_HOST', 'STEAMHARNESS_DEVELOPER_ASSISTANT_WORKDIR', 'STEAMHARNESS_DEVELOPER_ASSISTANT_WORKSPACE_MANIFEST']) { delete env[key]; }
    if (env.NODE_OPTIONS) { env.NODE_OPTIONS = env.NODE_OPTIONS.replace(/(?:--conditions=development|--conditions\s+development|-C=development|-C\s+development)/g, ''); }
    const project = request.project as Project | undefined;
    const defaultCwd = project && localProjectDirectory(storageDir, project.id);
    const explicit = (typeof request.workdir === 'string' ? request.workdir : undefined)
      ?? options.folderBot?.directory ?? project?.assistant?.workdir ?? options.workdir;
    let cwd = projectDir;
    if (defaultCwd) {
      if (storageDir === localAccountDirectory(options.accountKey)) prepareLocalDirectory(defaultCwd);
      else mkdirSync(defaultCwd, { recursive: true, mode: 0o700 });
      cwd = explicit ? realpathSync(explicit) : defaultCwd;
    }
    env.STEAMHARNESS_LOCAL_ACCOUNT_KEY = options.accountKey ?? 'local';
    env.STEAMHARNESS_PROJECT_WORKDIR = cwd;
    const detached = request.method === 'run' && process.platform !== 'win32';
    const child = spawn(process.execPath, [worker], { cwd: childProcessWorkingDirectory(cwd), env, shell: false, detached, stdio: ['pipe', 'pipe', 'pipe', 'ipc'], windowsHide: true });
    children.add(child);
    if (detached) detachedChildren.add(child);
    if (request.method === 'run') { active.set(String(request.runId), child); }
    const pending = new Map<string, { resolve(value: AgentSessionReceipt): void; reject(error: Error): void }>();
    if (request.method === 'run') controls.set(String(request.runId), (command, scopeId, attachments) => new Promise((resolve, reject) => {
      const send=()=>{const id = globalThis.crypto.randomUUID(); pending.set(id, { resolve, reject });
      child.send({ type: 'agent-control', id, command, scopeId, attachments }, error => {
        if (error) { pending.delete(id); reject(Object.assign(error, { code: 'STEAMHARNESS_WORKER_INTERRUPTED' })); }
      });};
      const configuration=request.configuration as ProjectConfigurationSnapshot|undefined;
      if(command.type==='cancel'||command.type==='fork'||!configuration?.profilePolicyVersion)send();
      else void configurations((request.project as Project)?.entryId).then(store=>store.snapshot({configuration,required:false})).then(send,reject);
    }));
    const entryCalls = new Map<string,AbortController>();
    const observed = new Set<string>();
    const unwatch = request.allowEntryCalls === true ? options.observeEntries?.(entryId => {
      if (observed.has(entryId) && child.connected) child.send({type:'entry-changed',entryId}, () => {});
    }) : undefined;
    child.on('message', (message: any) => {
      if (message?.type === 'entry-runtime-cancel') { entryCalls.get(message.id)?.abort(); return; }
      if (message?.type === 'entry-runtime' && typeof message.id === 'string') {
        const call = message.call;
        const current = request.project as Project | undefined;
        const perform = async () => {
          if (!options.entryRuntime || !current || !call || typeof call.entryId !== 'string' || request.method !== 'run'
            || !['bot','kanban','runs','project'].includes(call.action)
            || !call.input || typeof call.input !== 'object' || Array.isArray(call.input)) throw new Error('Entry control is unavailable.');
          const parent = runCancellation.get(String(request.runId))?.signal;
          parent?.throwIfAborted();
          if (disposed || !child.connected) throw new Error("The entry caller disconnected.");
          const allowed = current.projectType === 'bot' || current.projectType === 'workflow';
          if (!parent || request.allowEntryCalls !== true || request.readOnly || !allowed
            || current.entryId !== options.entryId || active.get(String(request.runId)) !== child || entryCalls.size >= 32 || entryCalls.has(message.id)) {
            throw Object.assign(new Error('Entry operation unavailable.'),{code:'ENTRY_RUNTIME_UNAVAILABLE'});
          }
          if (call.action === 'project') {
            if (call.entryId !== call.input.entryId) throw new Error('Invalid project operation.');
          } else if (call.action === 'kanban') validateBoardOperation(call.entryId,call.input);
          else if (call.action === 'bot') {
            validateBotOperation(call.input);
            if (current.entries.some(entry => entry.type === 'bot' && entry.entryId === call.entryId)) observed.add(call.entryId);
          } else {
            validateRunOperation(call.entryId,call.input);
            if (call.input.action === 'snapshot' && current.entries.some(entry => entry.type === 'workflow' && entry.entryId === call.entryId)) observed.add(call.entryId);
          }
          const cancellation = new AbortController();
          entryCalls.set(message.id,cancellation);
          const abortSignal = AbortSignal.any([parent,cancellation.signal]);
          // The parent derives provenance from the admitted worker, never its payload.
          try { return await options.entryRuntime({ entryId: call.entryId, action: call.action, input: call.input,
            sourceEntryId: current.entryId, projectId: current.id, actor, abortSignal,
            entryChain: request.entryChain as string[] | undefined,
            sourceRunId: typeof request.runId === 'string' ? request.runId : undefined,
            sourceConversationId: typeof request.conversationId === 'string' ? request.conversationId : undefined }); }
          finally { entryCalls.delete(message.id); }
        };
        const reply = (payload: Record<string, unknown>) => {
          if (!child.connected) return;
          // A final snapshot can outlive the worker. Its exit and stdout determine the run result.
          child.send({type:'entry-runtime-result', id:message.id, ...payload}, error => {
            if (error && !['EPIPE','ERR_IPC_CHANNEL_CLOSED'].includes((error as NodeJS.ErrnoException).code ?? '')) reject(error);
          });
        };
        void perform().then(value => reply({value}), error => reply({error:String(error.message), code:error.code}));
        return;
      }
      if (message?.type !== 'agent-receipt' || typeof message.id !== 'string') return;
      const waiter = pending.get(message.id); if (!waiter) return; pending.delete(message.id);
      if (message.error) waiter.reject(Object.assign(new Error(String(message.error)), { code: message.code, status: message.status }));
      else waiter.resolve(message.receipt);
    });
    let buffer = '', stderr = '', failure: string | undefined;
    let failureMetadata: Record<string, unknown> | undefined;
    let failureCode: string | undefined;
    let result: T | undefined;
    // Runs wait for completion or explicit cancellation without a wall-clock deadline.
    const fileBridge = request.method === 'kanban-bridge' && (request.call as { operation?: string } | undefined)?.operation?.startsWith('files.');
    const requestTimeout = fileBridge ? KANBAN_FILE_BRIDGE_REQUEST_TIMEOUT_MS : 30_000;
    const timeout = request.method === 'run' ? undefined : setTimeout(() => {
      failure = 'Workflow runtime request timed out.';
      if (request.method === 'kanban-bridge') failureCode = 'KANBAN_BRIDGE_TIMEOUT';
      child.kill('SIGTERM');
    }, requestTimeout);
    const forcedExit = request.method === 'run' ? undefined : setTimeout(() => child.kill('SIGKILL'), requestTimeout + 5_000);
    child.stdout!.setEncoding('utf8'); child.stderr!.setEncoding('utf8');
    const redactStderr = createSecretStreamRedactor(secrets);
    const redactStdout = createSecretStreamRedactor(secrets);
    const appendRuntimeLog = (text: string) => {
      if (!text) return;
      stderr = (stderr + text).slice(-200_000);
      onEvent?.({ type: 'runtime_log', text, runId: request.runId });
    };
    const emitStderr = (chunk: string, final = false) => {
      const text = String(redactProjectData(redactStderr(chunk, final), secrets));
      appendRuntimeLog(text);
    };
    const emitStdout = (chunk: string, final = false) => {
      const text = String(redactProjectData(redactStdout(chunk, final), secrets));
      appendRuntimeLog(text);
    };
    const PROTOCOL_PREFIX = '__STEAMHARNESS_WEB__';
    const parseProtocolFrame = (payload: string): boolean => {
      try {
        const message = redactProjectData(JSON.parse(payload), secrets, false) as { kind: string; value: T & Record<string, unknown>; error?: string; code?: string; metadata?: Record<string, unknown> };
        if (!message || typeof message !== 'object' || !['event', 'model-request', 'result', 'error'].includes(message.kind)) return false;
        if (message.kind === 'event') { onEvent?.(message.value); }
        if (message.kind === 'model-request') { onModelRequest?.(message.value as unknown as LLMBotModelRequestSnapshot); }
        if (message.kind === 'result') { result = message.value; }
        if (message.kind === 'error') { failure = message.error; failureMetadata = message.metadata; failureCode = typeof message.code === 'string' ? message.code : undefined; }
        return true;
      } catch {
        return false;
      }
    };
    child.stderr!.on('data', (chunk: string) => emitStderr(chunk));
    child.stdout!.on('data', (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        if (line.startsWith(PROTOCOL_PREFIX)) {
          if (!parseProtocolFrame(line.slice(PROTOCOL_PREFIX.length))) { failure = 'Invalid workflow runtime response.'; }
          continue;
        }
        const marker = line.indexOf(PROTOCOL_PREFIX);
        if (marker > 0 && parseProtocolFrame(line.slice(marker + PROTOCOL_PREFIX.length))) {
          if (request.method === 'run') emitStdout(`${line.slice(0, marker)}\n`);
          continue;
        }
        if (request.method === 'run') emitStdout(`${line}\n`);
      }
      if (request.method === 'run' && buffer.length > 4096 && !buffer.includes(PROTOCOL_PREFIX)) {
        const keep = PROTOCOL_PREFIX.length;
        emitStdout(buffer.slice(0, -keep));
        buffer = buffer.slice(-keep);
      }
    });
    const cleanup = () => {
      unwatch?.();
      for (const call of entryCalls.values()) call.abort();
      entryCalls.clear();
      clearTimeout(timeout); clearTimeout(forcedExit); children.delete(child); detachedChildren.delete(child);
      if (active.get(String(request.runId)) === child) { active.delete(String(request.runId)); controls.delete(String(request.runId)); }
      for (const waiter of pending.values()) waiter.reject(Object.assign(new Error('The agent owner disconnected.'), { code: 'STEAMHARNESS_WORKER_INTERRUPTED' }));
      pending.clear();
    };
    child.once('error', (error) => { cleanup(); reject(error); });
    child.once('close', (code, signal) => {
      if (buffer) {
        if (buffer.startsWith(PROTOCOL_PREFIX)) {
          if (!parseProtocolFrame(buffer.slice(PROTOCOL_PREFIX.length))) { failure = 'Invalid workflow runtime response.'; }
        } else if (request.method === 'run') {
          emitStdout(buffer);
        }
        buffer = '';
      }
      emitStdout('', true);
      emitStderr('', true);
      if (detached && child.pid && (cancelledChildren.has(child) || disposed)) {
        terminateWorkerTree(child, 'SIGTERM', true);
        const strayTimer = setTimeout(() => terminateWorkerTree(child, 'SIGKILL', true), 300);
        strayTimer.unref();
      }
      cleanup();
      if (failure) { reject(Object.assign(new Error(failure), { code: failureCode, metadata: failureMetadata })); }
      else if (result !== undefined) { if (request.method === 'run') { (result as Report).logs = String(redactProjectData(stderr, secrets)); } resolve(result); }
      else { reject(Object.assign(new Error(String(redactProjectData(stderr.trim(), secrets)) || `Workflow runtime exited (${signal ?? code}).`),
        { code: 'STEAMHARNESS_WORKER_INTERRUPTED' })); }
    });
    child.stdin!.on('error', () => undefined);
    child.stdout!.on('error', () => undefined);
    child.stderr!.on('error', () => undefined);
    child.stdin!.end(JSON.stringify({ ...request, userSettings, storageDir, folderBot: options.folderBot, runtimeProjectDir: projectDir, entryId: (request.project as Project)?.entryId ?? request.entryId ?? options.entryId,
      actor, runtimeHost, captureModelRequest: Boolean(onModelRequest) }));
  });
  const invokeRun = async (request: Record<string, unknown>, onEvent: (event: Record<string, unknown>) => void, signal: AbortSignal,
    onModelRequest?: (request: LLMBotModelRequestSnapshot) => void): Promise<Report> => {
    // A replacement host can start before its orphaned worker finishes cleanup.
    // Wait only for the storage owner of the original recovering request. Never
    // retry admission conflicts or steal a live owner's lock.
    const deadline = Date.now() + 35_000;
    while (true) {
      signal.throwIfAborted();
      try {
        const report = await invoke<Report>({ method: 'run', ...request }, onEvent, onModelRequest);
        if (disposed || !request.resumeConfiguration && !request.resumeAgent || !agentResumeRecoveryFailure(report) || Date.now() >= deadline) return report;
      } catch (error) {
        if (disposed || !request.resumeConfiguration && !request.resumeAgent || !agentResumeRecoveryFailure(error) || Date.now() >= deadline) throw error;
      }
      await delay(500, undefined, { signal });
    }
  };
  const suspendWorker = (child: ChildProcess) => {
    const grouped = detachedChildren.has(child);
    // Let the worker close IPC after parking. Closing both ends concurrently
    // can leave ChildProcess's close event pending.
    if (child.connected) child.send({ type: 'shutdown' }, error => { if (error) terminateWorkerTree(child, 'SIGTERM', grouped); });
    else terminateWorkerTree(child, 'SIGTERM', grouped);
    const timer = setTimeout(() => { if (children.has(child)) terminateWorkerTree(child, 'SIGKILL', grouped); }, 5_000); timer.unref();
    child.once('close', () => clearTimeout(timer));
  };
  const assertOpen = () => { if (disposed) throw new Error('Web runtime has stopped.'); };
  const projectDataDir = (project: Project) => runtimeDataDirectory(storageDir, project, options.folderBot?.id);
  const readManagedFile = async (filesDir: string, id: string): Promise<{ reference: Attachment; path: string }> => {
    if (typeof id !== 'string' || !/^wf_[a-f0-9]{32}$/.test(id)) { throw new Error('Invalid managed file id.'); }
    const reference = JSON.parse(await readFile(path.join(filesDir, id, 'metadata.json'), 'utf8')) as Attachment;
    return { reference, path: reference.path! };
  };
  const withLocalPersistence = async <T>(project: Project, action: (persistence: RuntimePersistence, dataDir: string) => Promise<T>, retryConflict = false): Promise<T> => {
    assertOpen();
    const dataDir = projectDataDir(project);
    const runtimeDirectory = path.join(dataDir, 'runtime');
    const run = async (persistence: RuntimePersistence) => {
      if (!retryConflict) return action(persistence, dataDir);
      const deadline = Date.now() + 2_500;
      let retryDelay = 25;
      while (true) {
        assertOpen();
        try { return await action(persistence, dataDir); }
        catch (error) {
          if ((error as { code?: string })?.code !== 'RUNTIME_STORAGE_OWNER_CONFLICT' || Date.now() >= deadline) throw error;
          await delay(retryDelay);
          retryDelay = Math.min(retryDelay * 2, 200);
        }
      }
    };
    const shared = options.persistence?.(runtimeDirectory);
    if (shared) return run(shared);
    const local = createLocalRuntimePersistence({ directory: runtimeDirectory });
    try { return await run(local); }
    finally { await local.close(); }
  };
  let agentStorageModule: Promise<typeof import('steamharness/agent')> | undefined;
  const loadAgentStorage = () => agentStorageModule ??= import('steamharness/agent');
  return {
    available: true,
    listSkills: (project, entrypointId) => invoke({ method: 'skills', project, entrypointId }),
    readSkill: (project, skillId, entrypointId) => invoke({ method: 'skills', project, entrypointId, skillId }),
    agentControl: async (runId, command, scopeId, attachments) => {
      const control = controls.get(runId);
      if (!control) throw Object.assign(new Error('The agent session is not ready.'), { code: 'AGENT_NOT_READY' });
      return control(command, scopeId, attachments);
    },
    forkAgentConversation: async (project, conversationId, command) => {
      if (!project?.folderPath) return invoke({ method: 'fork-conversation', project, conversationId, command });
      const { forkStoredAgentConversation } = await loadAgentStorage();
      return withLocalPersistence(project, persistence => forkStoredAgentConversation({ persistence, conversationId, command }));
    },
    isolateAgentConversation: async (project, sourceConversationId, conversationId, targetId, retireSource, fileIds, allowEmptySource) => {
      if (!project?.folderPath) return invoke({ method: 'isolate-conversation', project, sourceConversationId, conversationId, targetId, retireSource, fileIds, allowEmptySource });
      const { isolateStoredAgentConversation } = await loadAgentStorage();
      return withLocalPersistence(project, async (persistence, dataDir) => {
        if (allowEmptySource && !(await persistence.agentSessions(sourceConversationId)).length) {
          return { replacements: [], files: [], empty: true as const };
        }
        const filesDir = path.join(dataDir, 'files');
        const replacements: { from: string; to: string }[] = [], files: Attachment[] = [];
        const includedFiles = new Set(fileIds ?? []);
        for (const id of await readdir(filesDir).catch(() => [] as string[])) {
          if (!/^wf_[a-f0-9]{32}$/.test(id) || !includedFiles.has(id)) continue;
          const source = await readManagedFile(filesDir, id);
          if (source.reference.conversationId !== sourceConversationId) continue;
          const newId = `wf_${createHash('sha256').update(JSON.stringify([conversationId, id])).digest('hex').slice(0, 32)}`;
          const directory = path.join(filesDir, newId), preview = path.join(directory, 'preview');
          await mkdir(preview, { recursive: true });
          const content = path.join(directory, 'content'), previewPath = path.join(preview, path.basename(source.reference.name));
          await copyFile(path.join(filesDir, id, 'content'), content);
          await link(content, previewPath).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
          const reference: Attachment = { ...source.reference, id: newId, conversationId, path: previewPath, previewUrl: undefined, url: undefined };
          const metadata = path.join(directory, `${globalThis.crypto.randomUUID()}.tmp`);
          await writeFile(metadata, JSON.stringify(reference)); await rename(metadata, path.join(directory, 'metadata.json'));
          files.push(reference);
          if (source.reference.path) replacements.push({ from: source.reference.path, to: previewPath });
          replacements.push({ from: id, to: newId });
        }
        await isolateStoredAgentConversation({ persistence, sourceConversationId, conversationId, targetId, replacements, retireSource: retireSource === true });
        return { replacements, files };
      });
    },
    inspect: (paths, entryId) => invoke({ method: 'inspect', paths, entryId }),
    resolveParams: (project, request, entrypointId) => invoke({ method: 'resolve', project, request, entrypointId }),
    resolveLiveInput: (runId, { requestId, values, submittedAt }) => new Promise((resolve, reject) => {
      const child = active.get(runId);
      if (!child?.connected || runCancellation.get(runId)?.signal.aborted) { reject(new Error('The run is no longer waiting for input.')); return; }
      child.send({ type: 'live-input', input: { requestId, values, submittedAt } }, error => error ? reject(error) : resolve());
    }),
    run: async (request, onEvent, onModelRequest) => {
      const runId = String(request.runId), cancellation = new AbortController();
      runCancellation.set(runId, cancellation);
      const { abortSignal, ...serializable } = request;
      const stop = () => { cancellation.abort(abortSignal?.reason);
        const child = active.get(runId);
        if (child) cancelWorker(child);
      };
      abortSignal?.addEventListener('abort', stop, { once: true });
      try {
        abortSignal?.throwIfAborted();
        if(!request.configurationSelection)return await invokeRun({...serializable},onEvent,cancellation.signal,onModelRequest);
        const selection=request.configurationSelection;
        const configuration=await (await configurations(request.project.entryId)).snapshot({id:selection.id,runId:request.configurationRunId??request.runId,requireExisting:request.resumeConfiguration});
        if(configuration.accessSubject!==selection.subject||configuration.profileKey!==selection.profileKey)throw new Error('This run configuration is not available to this account.');
        return await invokeRun({...serializable,configuration},onEvent,cancellation.signal,onModelRequest);
      } finally { abortSignal?.removeEventListener('abort', stop); if (runCancellation.get(runId) === cancellation) runCancellation.delete(runId); }
    },
    uploadFiles: async (project, conversationId, files) => {
      assertOpen();
      if (!project?.folderPath) return invoke({ method: 'upload', project, conversationId, files });
      if (!Array.isArray(files) || files.length > 32) { throw new Error('Too many attachments.'); }
      const filesDir = path.join(projectDataDir(project), 'files');
      const managed = createServerProjectFileStore({ rootDir: filesDir, projectName: project.id, conversationId });
      const references: Attachment[] = [];
      for (const file of files) {
        if (typeof file.name !== 'string') { throw new Error('Invalid attachment.'); }
        if (typeof file.path === 'string') {
          const info = await stat(file.path);
          if (!info.isFile() || info.size > 50 * 1024 * 1024) { throw new Error('Attachment exceeds 50 MiB or is not a file.'); }
        }
        if (file.data && file.data.length > 70 * 1024 * 1024) { throw new Error('Attachment exceeds 50 MiB.'); }
        const buffer = typeof file.path === 'string' ? await readFile(file.path) : Buffer.from(file.data ?? '', 'base64');
        const created = await managed.createFile!({ name: file.name, mimeType: file.mimeType, buffer });
        const previewDir = path.join(filesDir, created.id, 'preview');
        await mkdir(previewDir);
        const previewPath = path.join(previewDir, path.basename(created.name));
        await link(path.join(filesDir, created.id, 'content'), previewPath);
        const reference: Attachment = { ...created, storage: 'local', url: undefined, path: previewPath };
        await writeFile(path.join(filesDir, created.id, 'metadata.json'), JSON.stringify(reference));
        references.push(reference);
      }
      return references;
    },
    readFile: async (project, id) => {
      assertOpen();
      if (!project?.folderPath) return invoke({ method: 'file', project, id });
      const filesDir = path.join(projectDataDir(project), 'files');
      return readManagedFile(filesDir, id);
    },
    deleteFiles: async (project, conversationId, ids) => {
      assertOpen();
      if (!project?.folderPath) { await invoke({ method: 'delete-files', project, conversationId, ids }); return; }
      const filesDir = path.join(projectDataDir(project), 'files');
      for (const id of ids ?? []) {
        const file = await readManagedFile(filesDir, id).catch(() => undefined);
        if (file?.reference.conversationId === conversationId) { await rm(path.join(filesDir, id), { recursive: true, force: true }); }
      }
    },
    deleteConversation: async (project, conversationId) => {
      if (!project?.folderPath) { await invoke({ method: 'delete-conversation', project, conversationId }); return; }
      const { deleteStoredAgentConversation } = await loadAgentStorage();
      await withLocalPersistence(project, async (persistence, dataDir) => {
        await deleteStoredAgentConversation({ persistence, conversationId });
        const filesDir = path.join(dataDir, 'files');
        for (const directory of await readdir(filesDir).catch(() => [] as string[])) {
          if (!/^wf_[a-f0-9]{32}$/.test(directory)) continue;
          const file = await readManagedFile(filesDir, directory).catch(() => undefined);
          if (file?.reference.conversationId === conversationId) { await rm(path.join(filesDir, directory), { recursive: true, force: true }); }
        }
      }, true);
    },
    cancelConversation: async (project, conversationId) => {
      if (!project?.folderPath) { await invoke({ method: 'cancel-conversation', project, conversationId }); return; }
      const { cancelStoredAgentConversation } = await loadAgentStorage();
      await withLocalPersistence(project, persistence => cancelStoredAgentConversation({ persistence, conversationId }), true);
    },
    cancel: (runId) => {
      for (const cancellation of runId ? [runCancellation.get(runId)] : runCancellation.values()) cancellation?.abort(new Error('Stopped.'));
      const running = runId ? [active.get(runId)].filter((child): child is ChildProcess => !!child) : [...active.values()];
      for (const child of running) cancelWorker(child);
    },
    suspend: runId => {
      const child = active.get(runId);
      if (child) suspendWorker(child);
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      process.off('exit', cleanupDetachedOnExit);
      for (const cancellation of runCancellation.values()) cancellation.abort(new Error('Web runtime has stopped.'));
      for (const child of children) suspendWorker(child);
    },
  };
}

function agentOwnerConflict(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object' || depth > 4) return false;
  const error = value as Record<string, any>;
  return error.code === 'RUNTIME_STORAGE_OWNER_CONFLICT' || error.metadata?.code === 'RUNTIME_STORAGE_OWNER_CONFLICT' || error.metadata?.agentFailure === 'owner_conflict' || ['cause', 'error', 'result'].some(key => agentOwnerConflict(error[key], depth + 1));
}

/** A resumed durable worker can lose the previous local lease during handoff. */
export function agentResumeRecoveryFailure(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object' || depth > 4) return false;
  const error = value as Record<string, any>;
  return agentOwnerConflict(error)
    || error.code === 'RUNTIME_STORAGE_LEASE_LOST'
    || error.metadata?.code === 'RUNTIME_STORAGE_LEASE_LOST'
    || ['cause', 'error', 'result'].some(key => agentResumeRecoveryFailure(error[key], depth + 1));
}

/**
 * Project code runs in a separate worker and must not inherit the Studio or
 * host process's deployment credentials. The scoped project and optional
 * assistant connections are added explicitly above.
 */
export function sanitizeWebWorkerEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const environment = Object.fromEntries(Object.entries(base).filter(([key, value]) => value !== undefined && !isPrivateEnvironmentKey(key)));
  return environment;
}

/**
 * Studio Control is a per-session capability the host injects only when it has
 * opened a control bridge. The assistant project reads these values once and
 * removes them before spawning coding tools, so the worker must receive all
 * three together; the generic TOKEN rule would otherwise strip only the token
 * and leave the MCP definition pointing at an unusable capability.
 */
const STUDIO_CONTROL_CAPABILITY_KEYS = new Set([
  'STEAMHARNESS_STUDIO_CONTROL_MCP_SERVER',
  'STEAMHARNESS_STUDIO_CONTROL_BRIDGE_URL',
  'STEAMHARNESS_STUDIO_CONTROL_BRIDGE_TOKEN',
]);

function isPrivateEnvironmentKey(key: string): boolean {
  if (STUDIO_CONTROL_CAPABILITY_KEYS.has(key)) { return false; }
  return key === 'NODE_OPTIONS' ||
    /^(?:STEAMHARNESS_(?:AI|LLM|SERVER|PUBLIC_SERVER|FILE_SERVER|STUDIO_INTERNAL)(?:_|$)|SUB2API_)/iu.test(key) ||
    /(?:^|_)(?:API[_-]?KEY|ACCESS[_-]?KEY(?:_ID)?|SECRET|TOKEN|PASSWORD|PRIVATE[_-]?KEY|DATABASE_URL|REDIS_URL|CREDENTIALS?|AUTH(?:ORIZATION)?|CONFIG)(?:$|_)/iu.test(key) ||
    /^(?:DOCKER_CONFIG|KUBECONFIG|SSH_AUTH_SOCK|GIT_(?:CONFIG|SSH|ASKPASS)|NPM_CONFIG_USERCONFIG|PIP_CONFIG_FILE|CARGO_HOME|AZURE_CONFIG_DIR)$/u.test(key);
}
