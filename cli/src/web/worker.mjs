import { readFileSync } from 'node:fs';
import { readFile, writeFile, readdir, rm, stat, mkdir, link, copyFile, rename } from 'node:fs/promises';
import { createTempDirectory } from '@steamharness/project-manifest/filesystem';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { resolve } from 'import-meta-resolve';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createWorkerTransport } from './worker-transport.mjs';
import { registerStudioRuntime } from '../studio-runtime.ts';
let ts;
let assistantScopeDirectory;
let agentHost;
let runtimePersistence;
let ownerDisconnected = false;
let forceStopped = false;
let shutdownTimer;
let handleAgentControl;
const pendingAgentControls = [];
const activeAgentControls = new Set();
const pendingEntryCalls = new Map();
const pendingLiveInputs = new Map();
function waitForInput(request, signal = controller.signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    if (pendingLiveInputs.has(request.requestId)) { reject(new Error('Input is already pending.')); return; }
    const cleanup = () => { pendingLiveInputs.delete(request.requestId); signal.removeEventListener('abort', abort); };
    const abort = () => { cleanup(); reject(signal.reason); };
    pendingLiveInputs.set(request.requestId, ({ values, submittedAt }) => {
      cleanup(); resolve({ requestId: request.requestId, nodeName: request.nodeName, request, values, submittedAt: new Date(submittedAt) });
    });
    signal.addEventListener('abort', abort, { once: true });
  });
}
const invokeEntry = (entryId, action, input, identity) => new Promise((resolve, reject) => {
  const signal = identity.abortSignal ?? controller.signal;
  if (!process.connected || ownerDisconnected) { reject(new Error('Entry control requires a local execution host.')); return; }
  if (signal.aborted) { reject(signal.reason); return; }
  const id = crypto.randomUUID();
  const finish = (error, value) => {
    if (!pendingEntryCalls.delete(id)) return;
    clearTimeout(timer); signal.removeEventListener('abort', aborted);
    error ? reject(error) : resolve(value);
  };
  const stop = error => {
    if (process.connected) process.send({type:'entry-runtime-cancel',id}, () => {});
    finish(error);
  };
  const aborted = () => stop(signal.reason ?? new Error('Entry call stopped.'));
  // Admission includes target initialization and persisting its receipt, but never
  // waits for the model. Match the Workflow bridge budget for these mutations.
  const timeout = 120_000;
  const timer = setTimeout(() => stop(Object.assign(new Error('Entry request timed out. Check its result before retrying.'), {code:'ENTRY_RUNTIME_TIMEOUT'})), timeout);
  pendingEntryCalls.set(id, { finish });
  signal.addEventListener('abort', aborted, { once: true });
  process.send({ type: 'entry-runtime', id, call: { entryId, action, input } }, error => { if (error) finish(error); });
});
const entryKanbanHost = { invoke:(entryId,input,identity) => invokeEntry(entryId,'kanban',input,identity) };
const entryListeners = new Map();
const entryRunHost = {
  invoke:(entryId,input,identity) => invokeEntry(entryId,'runs',input,identity),
  observe(entryId,refresh) {
    const listeners = entryListeners.get(entryId) ?? new Set();
    entryListeners.set(entryId,listeners); listeners.add(refresh);
    return () => { listeners.delete(refresh); if (!listeners.size) entryListeners.delete(entryId); };
  },
};
const entryBotHost = {invoke:(entryId,input,identity) => invokeEntry(entryId,'bot',input,identity), observe:entryRunHost.observe};
const dispatchAgentControl = message => {
  const pending = handleAgentControl(message);
  activeAgentControls.add(pending);
  void pending.finally(() => activeAgentControls.delete(pending));
};
const sendAgentReceipt = message => new Promise(resolve => {
  if (!process.connected) { resolve(); return; }
  process.send(message, () => resolve());
});


const write = process.stdout.write.bind(process.stdout);
const sendMessage = createWorkerTransport(process.stdout);
const send = (kind, value) => sendMessage({ kind, value });
console.log = console.error;
const controller = new AbortController();
const shutdown = (suspend = false) => {
  // Uncooperative project tools must not keep a dead owner's worker, sockets
  // or execution lease alive forever. Normal cleanup gets a bounded grace period.
  for (const waiting of [...pendingEntryCalls.values()]) waiting.finish(new Error('The entry caller disconnected.'));
  const graceMs = suspend ? 5_000 : 1_500;
  if (!suspend) {
    forceStopped = true;
    if (shutdownTimer) { clearTimeout(shutdownTimer); shutdownTimer = undefined; }
  }
  shutdownTimer ??= setTimeout(() => process.exit(1), graceMs).unref();
  if (suspend && agentHost) agentHost.suspend();
  else { agentHost?.close(); controller.abort(new Error(suspend ? 'Owner disconnected.' : 'Stopped.')); }
};
process.on('SIGTERM', () => shutdown());
process.on('SIGINT', () => shutdown());
const disconnectOwner = () => {
  ownerDisconnected = true;
  shutdown(true);
};
process.on('disconnect', disconnectOwner);
// Controls can arrive while stdin, Core or configuration is still loading.
// Keep them from the first IPC listener until the session handler is installed.
process.on('message', message => {
  if (message?.type === 'entry-changed') {
    for (const refresh of entryListeners.get(message.entryId) ?? []) refresh();
    return;
  }
  if (message?.type === 'live-input') {
    pendingLiveInputs.get(message.input?.requestId)?.(message.input);
    return;
  }
  if (message?.type === 'entry-runtime-result') {
    const waiting = pendingEntryCalls.get(message.id);
    waiting?.finish(message.error ? Object.assign(new Error(message.error),{code:message.code}) : undefined, message.value);
    return;
  }
  if (message?.type === 'cancel') shutdown(false);
  else if (message?.type === 'shutdown') disconnectOwner();
  else if (message?.type === 'agent-control') {
    if (handleAgentControl) dispatchAgentControl(message);
    else pendingAgentControls.push(message);
  }
});


async function requiresSystemAi(directory, coreUrl) {
  const skipped = new Set(['node_modules', 'vendor', 'dist', 'out', 'build', 'test', 'tests', '__tests__', 'fixtures']);
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || skipped.has(entry.name.toLowerCase())) { continue; }
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) { if (await requiresSystemAi(file, coreUrl)) { return true; } continue; }
    if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(entry.name) || /(?:\.d|\.test|\.spec)\.[cm]?[jt]sx?$/.test(entry.name) || (await stat(file)).size > 1024 * 1024) { continue; }
    ts ??= (await import(resolve('typescript', coreUrl))).default;
    const source = ts.createSourceFile(file, await readFile(file, 'utf8'), ts.ScriptTarget.Latest, true);
    let required = false;
    const visit = (node) => {
      if (required) { return; }
      if (ts.isCallExpression(node)) {
        const expression = node.expression;
        const name = ts.isPropertyAccessExpression(expression) ? expression.name.text
          : ts.isIdentifier(expression) ? expression.text
          : ts.isElementAccessExpression(expression) && ts.isStringLiteral(expression.argumentExpression) ? expression.argumentExpression.text : undefined;
        if (name === 'getServerLLMCredentials') { required = true; return; }
      }
      ts.forEachChild(node, visit);
    };
    visit(source); if (required) { return true; }
  }
  return false;
}

try {
  // Pipe requests can arrive in several chunks, including inside a UTF-8 sequence.
  const chunks = [];
  for await (const chunk of process.stdin) { chunks.push(chunk); }
  const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const projectDir = path.resolve(request.project?.folderPath ?? request.paths?.[0]);
  const runtimeProjectDir = path.resolve(request.runtimeProjectDir ?? projectDir);
  let coreUrl;
  // An assistant's executor is separate from the project that owns its runtime.
  const coreBase = process.env.STEAMHARNESS_STUDIO_RUNTIME === '1' ? import.meta.url : pathToFileURL(path.join(runtimeProjectDir, 'package.json')).href;
  try { coreUrl = resolve('steamharness', coreBase); }
  catch { throw new Error('Install steamharness in the project before starting steamharness web.'); }
  const harnessPath = fileURLToPath(coreUrl);
  let manifestDir = path.dirname(harnessPath);
  let coreManifest;
  for (let depth = 0; depth < 12; depth++) {
    try {
      const manifest = JSON.parse(readFileSync(path.join(manifestDir, 'package.json'), 'utf8'));
      if (manifest.name === 'steamharness') { coreManifest = manifest; break; }
    } catch {}
    const parent = path.dirname(manifestDir);
    if (parent === manifestDir) break;
    manifestDir = parent;
  }
  if (!coreManifest) { throw new Error('Cannot identify the project steamharness version.'); }
  if (['inspect', 'run', 'resolve', 'skills'].includes(request.method) || import.meta.url.includes('/src/web/')) {
    const { register } = await import('tsx/esm/api');
    const tsconfig = path.join(projectDir, 'tsconfig.json');
    register({ tsconfig: await stat(tsconfig).then(() => tsconfig, () => false) });
    registerStudioRuntime();
  }
  const {  inspectLocalProjectStructure, resolveLocalProjectParams, runLocalProjectWithReport, createKanbanArtifactEntryPath,
  createLocalProjectFileStore, createServerProjectFileStore, createProjectFileStore,
} = await import(coreUrl);
  const core = await import(coreUrl);
  if (core.LOCAL_STORAGE_PROTOCOL_VERSION !== 2) throw new Error('Update the project SDK to use the unified local storage layout.');
  if (request.folderBot && core.LOCAL_FOLDER_CONTEXT_PROTOCOL_VERSION !== 1) throw new Error('Update the project SDK to run a local folder Bot.');
  if (request.folderBot?.profileRecord && core.LOCAL_BOT_PROFILE_PROTOCOL_VERSION !== 1) throw new Error('Update the project SDK to use this folder Bot profile.');
  // IPC callbacks execute outside the async scope that registered the listener.
  // Re-enter the same run snapshot for every command and its asynchronous work.
  const connection = (url, token) => url && token ? { serverUrl: url, accessToken: token } : undefined;
  const platform = {
    project: connection(process.env.STEAMHARNESS_SERVER_URL, process.env.STEAMHARNESS_SERVER_ADMIN_KEY),
    ai: connection(process.env.STEAMHARNESS_AI_SERVER_URL, process.env.STEAMHARNESS_AI_API_KEY),
  };
  const withSettings = run => {
    const configured = () => request.userSettings !== undefined && typeof core.withUserSettings === 'function'
      ? core.withUserSettings(request.userSettings, run) : run();
    return typeof core.withPlatformConnections === 'function' ? core.withPlatformConnections(platform, configured) : configured();
  };
  const execute = async () => {
  const language = /^zh/i.test(process.env[core.STEAMHARNESS_RUNTIME_LOCALE_ENV] ?? process.env.STEAMHARNESS_LOCALE ?? 'en') ? 'zh-CN' : 'en';
  const { readProjectInfo, resolveProjectName } = await import('@steamharness/project-info');
  if (request.method === 'inspect') {
    const projects = [];
    const errors = [];
    let memoryManagement, memoryDirectories, settingsChildren;
    try {
      const storage = await import(resolve('steamharness/runtime-storage', coreUrl));
      memoryManagement = storage.BOT_MEMORY_MANAGEMENT_VERSION;
      memoryDirectories = storage.BOT_MEMORY_DIRECTORY_VERSION;
      settingsChildren = storage.BOT_SETTINGS_CHILD_VERSION;
    }
    catch { /* An older SDK may not export runtime storage. */ }
    for (const folderPath of request.paths) {
      try {
        const pkg = JSON.parse(readFileSync(path.join(folderPath, 'steamharness.json'), 'utf8'));
        const manifest = await core.readProjectManifestFromDirectory(folderPath);
        for (const registration of manifest.entries.filter(entry => !request.entryId || entry.entryId === request.entryId)) {
        const structure = inspectLocalProjectStructure({ projectDir: folderPath, entryId: registration.entryId });
        const projectInfo = readProjectInfo(pkg);
        const parameters = (entry) => ({ fields: entry.params ?? [], paramLayout: entry.paramLayout, paramResolver: entry.paramResolver, tools: entry.tools, tokenUsage: entry.tokenUsage });
        projects.push({
          id: manifest.projectId,
          entryId: registration.entryId, entryRoot: path.resolve(folderPath, registration.root),
          aggregateName: resolveProjectName(pkg.name, projectInfo, language),
          entries: manifest.entries, defaultEntry: manifest.defaultEntry,
          imports: manifest.imports, exports: manifest.exports,
          runtime: { harnessVersion: coreManifest.version, harnessPath, botSettingsChildVersion: settingsChildren, botMemoryManagementVersion: memoryManagement, botMemoryDirectoryVersion: memoryDirectories, folderBotProfileVersion: core.LOCAL_BOT_PROFILE_PROTOCOL_VERSION, botCredentialInputVersion: core.BOT_CREDENTIAL_INPUT_VERSION, botCredentialUseVersion: core.BOT_CREDENTIAL_USE_VERSION },
          folderPath,
          name: resolveProjectName(registration.name, readProjectInfo(registration), language),
          manifest: Object.fromEntries(['name', 'version', 'description'].filter(key => typeof pkg[key] === 'string').map(key => [key, pkg[key]])),
          projectType: structure.projectType,
          distribution: structure.distribution ?? "source",
          projectCard: registration.projectCard,
          aggregateProjectCard: manifest.projectCard ?? manifest.entries.find(entry => entry.entryId === manifest.defaultEntry)?.projectCard,
          ...parameters(structure),
          entrypoints: (structure.entrypoints ?? []).map((entry) => ({ id: entry.id, readOnly: entry.readOnly, title: entry.title, group: entry.group, description: entry.description, execution: entry.execution, ...parameters(entry) })),
          definitions: structure.definitions,
          execution: structure.execution,
          diagnostics: structure.diagnostics,
          defaultEntrypoint: structure.defaultEntrypoint,
          artifactEntry: structure.kanban ? createKanbanArtifactEntryPath(structure.kanban) : undefined,
          kanban: structure.kanban ? { artifactDir: structure.kanban.artifactDir, entry: structure.kanban.entry } : undefined,
          projectInfo: readProjectInfo(registration),
          conversation: structure.conversation,
          requiresLogin: await requiresSystemAi(path.resolve(folderPath, registration.root), coreUrl),
        });
        }
      } catch (error) {
        const details = (Array.isArray(error.metadata?.violations) ? error.metadata.violations : []).map(violation => violation?.message).filter(message => typeof message === 'string');
        errors.push(`${folderPath}: ${[error.message, ...new Set(details)].join('\n')}`);
      }
    }
    await send('result', { projects, errors });
  } else if (request.project?.folderPath) {
    const { botMemoryDirectoryScope, createWebBotMemoryDirectories, runtimeDataDirectory } = await import(new URL(import.meta.url.includes('/src/web/') ? './project-data-directory.ts' : './project-data-directory.mjs', import.meta.url));
    const dataDir = runtimeDataDirectory(request.storageDir, request.project, request.folderBot?.id);
    if (request.project.assistant) {
      const assistant = request.project.assistant;
      const requestedWorkdir = typeof request.workdir === 'string' && path.isAbsolute(request.workdir) ? request.workdir : undefined;
      const selectedWorkdir = requestedWorkdir ?? assistant.workdir;
      const matchingRoot = assistant.roots.find(root => root.folderPath === selectedWorkdir);
      if (!requestedWorkdir && !matchingRoot) { throw new Error('steamharness assistant working directory is not an opened workspace folder.'); }
      await mkdir(dataDir, { recursive: true });
      assistantScopeDirectory = await createTempDirectory(dataDir, 'scope-');
      const manifestPath = path.join(assistantScopeDirectory, 'workspace.json');
      const useAssistantRoots = !!matchingRoot && selectedWorkdir === assistant.workdir;
      const manifest = useAssistantRoots
        ? { schemaVersion: 2, primaryTarget: { kind: 'folder', folderId: matchingRoot.uri }, warnings: [],
          roots: assistant.roots.map(root => ({ target: { kind: 'folder', folderId: root.uri }, name: root.name, rootPath: root.folderPath, role: root === matchingRoot ? 'primary' : 'linked', depth: root === matchingRoot ? 0 : 1 })) }
        : (() => {
          const target = { kind: 'folder', folderId: pathToFileURL(selectedWorkdir).href };
          return { schemaVersion: 2, primaryTarget: target, warnings: [],
            roots: [{ target, name: path.basename(selectedWorkdir) || selectedWorkdir, rootPath: selectedWorkdir, role: 'primary', depth: 0 }] };
        })();
      await writeFile(manifestPath, JSON.stringify(manifest));
      process.env.STEAMHARNESS_DEVELOPER_ASSISTANT_HOST = 'vscode';
      process.env.STEAMHARNESS_DEVELOPER_ASSISTANT_WORKDIR = selectedWorkdir;
      process.env.STEAMHARNESS_DEVELOPER_ASSISTANT_WORKSPACE_MANIFEST = manifestPath;
    }
    const runtimeWorkspace = { kind: request.project.assistant ? 'assistant' : 'local', projectId: request.project.id, entryId: request.project.entryId,
      localKey: createHash('sha256').update(dataDir).digest('hex') };
    const { createLocalRuntimePersistence, BOT_MEMORY_DIRECTORY_VERSION } = await import(resolve('steamharness/runtime-storage', coreUrl));
    const runtimeDirectory = path.join(dataDir, 'runtime');
    runtimePersistence = createLocalRuntimePersistence({ directory: runtimeDirectory,
      allowBotSettings: request.method === 'run' && request.runtimeHost?.kind === 'studio' && request.allowBotSettings === true,
      allowBotArtifactPublish: request.method === 'run' && request.runtimeHost?.kind === 'studio' && request.allowBotArtifactPublish === true && !request.folderBot?.background });
    if (request.method === 'run' && request.runtimeHost?.kind === 'studio' && BOT_MEMORY_DIRECTORY_VERSION === 1) {
      const scope = botMemoryDirectoryScope(request.project, request.folderBot);
      if (scope) runtimePersistence.botMemoryDirectories = createWebBotMemoryDirectories(scope, {
        storageDir: request.storageDir, runtimeDirectory, projectId: request.project.id, persistence: runtimePersistence, createPersistence: createLocalRuntimePersistence,
      });
    }
    if (runtimePersistence && request.method === 'run' && request.resumeAgent) {
      const deadline = Date.now() + 35_000;
      const acquire = async operation => {
        let retryDelay = 25;
        while (true) {
          controller.signal.throwIfAborted();
          try { return await operation(); }
          catch (error) {
            if (error.code !== 'RUNTIME_STORAGE_OWNER_CONFLICT' || Date.now() >= deadline) throw error;
            await wait(retryDelay, undefined, { signal: controller.signal });
            retryDelay = Math.min(retryDelay * 2, 250);
          }
        }
      };
      // The previous worker may still be releasing its local execution lock.
      const persistence = runtimePersistence;
      runtimePersistence = { ...persistence,
        acquire: (...args) => acquire(() => persistence.acquire(...args)),
        agentStorage: (...args) => {
          const factory = persistence.agentStorage(...args);
          return { ...factory, open: () => acquire(() => factory.open()) };
        },
      };
    }
    const storage = { host: 'local', local: { runtimeWorkspace, runtimePersistence } };
    const requireRuntimePersistence = () => runtimePersistence;

    const filesDir = path.join(dataDir, 'files');
    const createdFiles = [];
    const managed = createServerProjectFileStore({ rootDir: filesDir, projectName: request.project.id, conversationId: request.conversationId });
    const createFile = async (input) => {
      const file = await managed.createFile(input);
      const previewDir = path.join(filesDir, file.id, 'preview');
      await mkdir(previewDir);
      const previewPath = path.join(previewDir, path.basename(file.name));
      await link(path.join(filesDir, file.id, 'content'), previewPath);
      const reference = { ...file, storage: 'local', url: undefined, path: previewPath };
      await writeFile(path.join(filesDir, file.id, 'metadata.json'), JSON.stringify(reference));
      createdFiles.push(reference);
      if (request.method === 'run') { await send('event', { type: 'file_created', file: reference, runId: request.runId }); }
      return reference;
    };
    const readManagedFile = async (id) => {
      if (typeof id !== 'string' || !/^wf_[a-f0-9]{32}$/.test(id)) { throw new Error('Invalid managed file id.'); }
      const reference = JSON.parse(await readFile(path.join(filesDir, id, 'metadata.json'), 'utf8'));
      return { reference, path: reference.path };
    };
    if (request.method === 'skills') {
      const options = { projectDir: request.project.folderPath, entryId: request.project.entryId, entrypointId: request.entrypointId };
      if (typeof core.listLocalProjectSkills !== 'function' || typeof core.readLocalProjectSkill !== 'function') {
        throw new Error('Update this project\'s SteamHarness runtime to browse its skill guides.');
      }
      await send('result', request.skillId === undefined ? await core.listLocalProjectSkills(options)
        : await core.readLocalProjectSkill({ ...options, skillId: request.skillId }));
    } else if (request.method === 'resolve') {
      await send('result', await resolveLocalProjectParams({
        projectDir: request.project.folderPath,
        entryId: request.project.entryId,
        actor: request.actor,
        entrypointId: request.entrypointId,
        request: request.request,
        configuration: request.configuration,
        storage,
        abortSignal: controller.signal,
      }));
    } else if (request.method === 'run') {
      const configuration = await (await core.createLocalProjectConfigurationStore(projectDir, { entryId: request.project.entryId })).snapshot({runId:request.configurationRunId ?? request.runId,configuration:request.configuration,requireExisting:request.resumeConfiguration});
      let agentControl;
      let runFinished = false;
      let runFailure;
      if (request.project.conversation?.durable?.enabled || request.project.conversation?.recovery?.enabled) {
        const agent = await import(resolve('steamharness/agent', coreBase));
        controller.signal.throwIfAborted();
        agentHost = agent.createAgentSessionHost(request.conversationId, { resume: request.resumeAgent === true, interrupt: request.interruptAgent === true });
        if (ownerDisconnected) agentHost.suspend();
      }
      if (request.project.conversation?.durable?.enabled) {
        const agent = await import(resolve('steamharness/agent', coreBase));
        agentControl = async ({ command, scopeId, attachments }) => core.withProjectConfiguration(configuration, async () => {
          if (typeof scopeId !== 'string' || !command || typeof command.requestId !== 'string') throw new Error('Invalid agent command.');
          if(!['cancel','fork'].includes(command.type))await core.assertProjectConfigurationAccess(projectDir,configuration, request.project.entryId);
          let prepared = command;
          if (attachments?.length) {
            if (command.type !== 'submit' || attachments.length > 32) throw new Error('Invalid agent attachments.');
            const images = [];
            for (const attachment of attachments) {
              const file = await readManagedFile(attachment.id);
              if (file.reference.conversationId !== scopeId || file.reference.kind !== 'image') throw new Error('The attachment does not belong to this conversation.');
              images.push({ data: (await readFile(file.path)).toString('base64'), mimeType: file.reference.mimeType });
            }
            prepared = { ...command, images };
          }
          while (true) {
            try { return await agent.controlAgentSession(request.conversationId, prepared); }
            catch (error) {
              if (error.code !== 'AGENT_NOT_READY') throw error;
              if (prepared.type === 'fork') return agent.forkStoredAgentConversation({ persistence: requireRuntimePersistence(), conversationId: request.conversationId, command: prepared });
              if (controller.signal.aborted) throw Object.assign(new Error('The agent owner disconnected.'), { code: 'STEAMHARNESS_WORKER_INTERRUPTED' });
              if (runFinished) throw Object.assign(new Error(runFailure ?? 'The workflow ended without an active agent session.'), { code: 'AGENT_SESSION_ENDED' });
              await new Promise(resolve => setTimeout(resolve, 25));
            }
          }
        },projectDir,request.project.entryId);
        handleAgentControl = async message => {
          try {
            const receipt = await withSettings(() => agentControl(message));
            await sendAgentReceipt({ type: 'agent-receipt', id: message.id, receipt });
          } catch (error) { await sendAgentReceipt({ type: 'agent-receipt', id: message.id, error: error.message, code: error.code ?? error.cause?.code ?? (error.name === 'TimeoutError' ? 'AGENT_COMMAND_TIMEOUT' : undefined),
            status: typeof (error.status ?? error.statusCode) === 'number' ? error.status ?? error.statusCode : undefined }); }
        };
        for (const message of pendingAgentControls.splice(0)) dispatchAgentControl(message);
      }
      const running = runLocalProjectWithReport({
        runtimeHost: request.runtimeHost,
        uploadDirectory: path.join(dataDir, 'files', 'uploads'),
        folderContext: request.folderBot && { directory: request.gitWorktree ? request.workdir : request.folderBot.directory, projectId: request.folderBot.projectId, permissionCeiling: request.folderBot.permissionCeiling, profile: request.folderBotProfile },
        entryBotHost: request.allowEntryCalls === true ? entryBotHost : undefined,
        entryKanbanHost: request.allowEntryCalls === true ? entryKanbanHost : undefined,
        entryRunHost: request.allowEntryCalls === true ? entryRunHost : undefined,
        entryProjectHost: request.allowEntryCalls === true ? {
          request: (operation, identity) => invokeEntry(operation.entryId, 'project', operation, identity),
        } : undefined,
        entryCall: request.entryCall,
        readOnly: request.readOnly === true,
        expectedBotEngine: request.project.conversation?.engine,
        workdir: request.workdir,
        configuration,
        configurationRunId: request.configurationRunId,
        projectDir: request.project.folderPath,
        entryId: request.project.entryId,
        actor: request.actor,
        args: request.args,
        entrypointId: request.entrypointId,
        conversationId: request.conversationId,
        runId: request.runId,
        storage,
        fileStore: createProjectFileStore({ resolveStore: createLocalProjectFileStore({ rootDir: filesDir, allowAbsolutePaths: true }), createFile }),
        toolPermissionPolicies: request.toolPermissionPolicies,
        userInput: {
          __projectResumeRuntimeEventAfterRequestId: request.resumeAfterRequestId,
          getResolvedInput: (id) => {
            const input = request.resolvedInputs?.find((input) => input.requestId === id);
            return input && { ...input, submittedAt: new Date(input.submittedAt), request: input.request && { ...input.request, createdAt: new Date(input.request.createdAt) } };
          },
          requestInput: () => undefined,
          ...(request.transientCall !== true && {waitForInput}),
          ...(request.allowBotCredentialInput === true && request.runtimeHost?.kind === 'studio' && !request.readOnly && core.BOT_CREDENTIAL_INPUT_VERSION === 1
            ? { ...(Array.isArray(core.BOT_CREDENTIAL_KINDS) && { credentialKinds: core.BOT_CREDENTIAL_KINDS.filter(kind =>
              ['api-key', 'password', 'ssh-private-key'].includes(kind) || kind === 'structured' && request.allowBotCredentialStructured === true) }),
              waitForCredential: async (input, signal) => {
                const receipt = await waitForInput(input, signal);
                if (receipt.requestId !== input.requestId || !core.isBotCredentialStatus(receipt.values?.status)) throw new Error('Invalid Bot credential receipt.');
                if (typeof core.parseBotCredentialCaptureReceipt !== 'function') return receipt.values.status;
                const capture = core.parseBotCredentialCaptureReceipt(receipt.values);
                if (!capture) throw new Error('Invalid Bot credential receipt.');
                return capture;
              }, ...(request.allowBotCredentialUse === true && core.BOT_CREDENTIAL_USE_VERSION === 1 && {
              ...(core.BOT_CREDENTIAL_HOST_USE_VERSION === 1 && { credentialUseOperations: core.parseBotCredentialUseOperations([
                ...(request.botCredentialUseOperations ?? []),
                ...(core.BOT_CREDENTIAL_HOST_SCOPES_VERSION === 1 ? request.botCredentialScopedOperations ?? [] : []),
              ]) }),
              waitForCredentialUse: async (input, signal) => {
                if (input.credentialUse?.connector !== 'host') return { status: 'failed' };
                const receipt = await waitForInput(input, signal);
                const result = core.parseBotCredentialUseResult(receipt.values, input.credentialUse);
                if (receipt.requestId !== input.requestId || !result) throw new Error('Invalid Bot credential use receipt.');
                return result;
              },
            }) } : {}),
        },
        abortSignal: controller.signal,
        onRuntimeEvent: (event) => send('event', event),
        nodeHooks: request.captureModelRequest === true ? { onLLMBotModelRequest: snapshot => send('model-request', snapshot) } : undefined,
      }).then(report => {
        if (report.status === 'failed') runFailure = report.result?.error?.message ?? report.result?.data?.errMessage;
        return report;
      }, error => { runFailure = error.message; throw error; }).finally(() => { runFinished = true; });
      const initialCommands = (request.agentCommands ?? []).map(async command => {
        try { const receipt = await agentControl?.(command); await send('event', { type: 'agent_command_receipt', receipt }); }
        catch (error) { await send('event', { type: 'agent_command_failed', requestId: command.command.requestId, targetId: command.command.targetId, message: error.message, code: error.code ?? error.cause?.code ?? (error.name === 'TimeoutError' ? 'AGENT_COMMAND_TIMEOUT' : undefined),
          status: typeof (error.status ?? error.statusCode) === 'number' ? error.status ?? error.statusCode : undefined }); }
      });
      const report = await running;
      await Promise.all(initialCommands);
      agentHost?.close();
      const data = report.result?.data;
      const outputItems = data?.output?.items ?? data?.items ?? report.outputs?.flatMap((entry) => entry.output?.items ?? []) ?? [];
      const items = request.project.projectType === 'workflow'
        ? [...new Map(outputItems.map((item, index) => [item.id ?? `item-${index}`, item])).values()]
        : outputItems;
      await send('result', { ...report, output: { items }, files: createdFiles });
    } else if (request.method === 'upload') {
      if (!Array.isArray(request.files) || request.files.length > 32) { throw new Error('Too many attachments.'); }
      const references = [];
      for (const file of request.files) {
        if (typeof file.name !== 'string') { throw new Error('Invalid attachment.'); }
        if (typeof file.path === 'string') {
          const info = await stat(file.path);
          if (!info.isFile() || info.size > 50 * 1024 * 1024) { throw new Error('Attachment exceeds 50 MiB or is not a file.'); }
        }
        if (file.data?.length > 70 * 1024 * 1024) { throw new Error('Attachment exceeds 50 MiB.'); }
        const buffer = typeof file.path === 'string' ? await readFile(file.path) : Buffer.from(file.data ?? '', 'base64');
        references.push(await createFile({ name: file.name, mimeType: file.mimeType, buffer }));
      }
      await send('result', references);
    } else if (request.method === 'file') {
      await send('result', await readManagedFile(request.id));
    } else if (request.method === 'delete-files') {
      for (const id of request.ids ?? []) {
        const file = await readManagedFile(id).catch(() => undefined);
        if (file?.reference.conversationId === request.conversationId) { await rm(path.join(filesDir, id), { recursive: true, force: true }); }
      }
      await send('result', { deleted: true });
    } else if (request.method === 'fork-conversation') {
      const { forkStoredAgentConversation } = await import(resolve('steamharness/agent', coreUrl));
      if (typeof forkStoredAgentConversation !== 'function') throw new Error('Update this project\'s SteamHarness runtime to fork stored conversations.');
      await send('result', await forkStoredAgentConversation({ persistence: requireRuntimePersistence(), conversationId: request.conversationId, command: request.command }));
    } else if (request.method === 'isolate-conversation') {
      const persistence = requireRuntimePersistence();
      if (request.allowEmptySource && !(await persistence.agentSessions(request.sourceConversationId)).length) {
        await send('result', { replacements: [], files: [], empty: true });
        return;
      }
      const { isolateStoredAgentConversation } = await import(resolve('steamharness/agent', coreUrl));
      if (typeof isolateStoredAgentConversation !== 'function') throw new Error('Update this project\'s SteamHarness runtime to create independent conversations.');
      const replacements = [], files = [];
      const includedFiles = new Set(request.fileIds ?? []);
      // Copies have deterministic identities so a lost receipt can be retried.
      // Historical paths keep working after either conversation is deleted.
      for (const id of await readdir(filesDir).catch(() => [])) {
        if (!/^wf_[a-f0-9]{32}$/.test(id) || !includedFiles.has(id)) continue;
        const source = await readManagedFile(id);
        if (source.reference.conversationId !== request.sourceConversationId) continue;
        const newId = `wf_${createHash('sha256').update(JSON.stringify([request.conversationId, id])).digest('hex').slice(0, 32)}`;
        const directory = path.join(filesDir, newId), preview = path.join(directory, 'preview');
        await mkdir(preview, { recursive: true });
        const content = path.join(directory, 'content'), previewPath = path.join(preview, path.basename(source.reference.name));
        await copyFile(path.join(filesDir, id, 'content'), content);
        await link(content, previewPath).catch(error => { if (error.code !== 'EEXIST') throw error; });
        const reference = { ...source.reference, id: newId, conversationId: request.conversationId, path: previewPath, previewUrl: undefined, url: undefined };
        const metadata = path.join(directory, `${crypto.randomUUID()}.tmp`);
        await writeFile(metadata, JSON.stringify(reference)); await rename(metadata, path.join(directory, 'metadata.json'));
        files.push(reference);
        if (source.reference.path) replacements.push({ from: source.reference.path, to: previewPath });
        replacements.push({ from: id, to: newId });
      }
      await isolateStoredAgentConversation({ persistence, sourceConversationId: request.sourceConversationId,
        conversationId: request.conversationId, targetId: request.targetId, replacements, retireSource: request.retireSource === true });
      await send('result', { replacements, files });
    } else if (request.method === 'cancel-conversation' || request.method === 'delete-conversation') {
      const { cancelStoredAgentConversation, deleteStoredAgentConversation } = await import(resolve('steamharness/agent', coreUrl));
      await (request.method === 'delete-conversation' ? deleteStoredAgentConversation : cancelStoredAgentConversation)({ persistence: requireRuntimePersistence(), conversationId: request.conversationId });
      if (request.method === 'cancel-conversation') { await send('result', { cancelled: true }); }
      else {
      for (const directory of await readdir(filesDir).catch(() => [])) {
        if (!/^wf_[a-f0-9]{32}$/.test(directory)) { continue; }
        const file = await readManagedFile(directory).catch(() => undefined);
        if (file?.reference.conversationId === request.conversationId) { await rm(path.join(filesDir, directory), { recursive: true, force: true }); }
      }
      await send('result', { deleted: true });
      }
    } else { throw new Error('Unknown runtime method.'); }
  } else { throw new Error('Unknown runtime method.'); }
  };
  await withSettings(execute);
} catch (error) {
  await sendMessage({ kind: 'error', error: error.message, code: error.code, metadata: error.metadata, status: error.metadata?.status });
  process.exitCode = 1;
} finally {
  // Startup failures still owe receipts to controls admitted during loading.
  // Flush those replies before closing IPC, so callers get the real failure.
  if (activeAgentControls.size) {
    const flush = (async () => { while (activeAgentControls.size) await Promise.all([...activeAgentControls]); })();
    if (forceStopped) {
      let timer;
      await Promise.race([flush, new Promise(resolve => { timer = setTimeout(resolve, 300); timer.unref?.(); })]);
      clearTimeout(timer);
    } else {
      await flush;
    }
  }
  agentHost?.close();
  await runtimePersistence?.close();
  if (assistantScopeDirectory) { await rm(assistantScopeDirectory, { recursive: true, force: true }).catch(() => undefined); }
  // Cleanup has joined the durable scheduler and released its storage owner.
  // A disconnected worker has no further jobs; an unfinished HTTP body must
  // not keep this orphan alive and prevent the next owner from taking over.
  if (ownerDisconnected) write('', () => process.exit(process.exitCode ?? 0));
  else if (process.connected) process.disconnect();
}
