import { initI18n } from '@steamharness/i18n';
import { readProjectManifestFromDirectory } from '@steamharness/project-manifest/node';
import type { WebConnection } from '../web/runtime';
import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startWebServer, temporaryRuntimePersistence } from './web-test-storage';
import { encodeSession } from '../web/conversation-history';
import type { ConversationSession, InputRequest, Project, Report, ResolvedInput, Run, Runtime } from '../web/workflow-types';
import type { BotCredentialHost } from '../web/bot-credential-host';
import type { AgentSessionSnapshot } from 'steamharness/agent';
import { parseBotCredentialUse } from 'steamharness';

const apps: Awaited<ReturnType<typeof startWebServer>>[] = [], folders: string[] = [];
beforeEach(() => { initI18n({ preference: 'en' }); });
afterEach(async () => {
  try {
    for (const app of apps.splice(0)) await app.close();
  } finally {
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
  }
});

async function fixture(options: {
  id?: unknown; connection?: WebConnection; platform?: boolean; savedServer?: string; fail?: boolean; webApp?: boolean;
  configurationChanged?: Parameters<typeof startWebServer>[0]['onWebAppConfigurationChanged'];
  restrictedEntry?: string; botSettings?: boolean; botSettingsChildren?: boolean; localHistory?: ConversationSession[];
  folderHistory?: ConversationSession[];
  recovery?: 'manual' | 'automatic'; durable?: boolean; inputQueue?: boolean; submission?:boolean; permissionDefault?: boolean;
  credentials?: { host: BotCredentialHost; policy?: 'read-only' | 'workspace' | 'auto'; ceiling?: 'read-only' | 'workspace' | 'auto'; legacy?: boolean; previewKey?: string };
} = {}) {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'aggregate-web-'))); folders.push(directory);
  const history = await realpath(await mkdtemp(path.join(os.tmpdir(), 'aggregate-web-history-'))); folders.push(history);
  vi.spyOn(os, 'homedir').mockReturnValue(path.join(directory, 'host'));
  vi.stubEnv('STEAMHARNESS_CLI_AUTH_DIR', path.join(directory, 'auth'));
  vi.stubEnv('STEAMHARNESS_SERVER_URL', ''); vi.stubEnv('STEAMHARNESS_SERVER_ADMIN_KEY', '');
  if (options.credentials) vi.stubEnv('STEAMHARNESS_WEB_HOST', 'studio');
  if (options.savedServer) {
    await mkdir(path.join(directory, 'auth'));
    await writeFile(path.join(directory, 'auth/workflow-auth-dev.json'), JSON.stringify({ serverUrl: options.savedServer, apiKey: 'cached-token' }));
    vi.stubEnv('STEAMHARNESS_SERVER_URL', options.savedServer); vi.stubEnv('STEAMHARNESS_SERVER_ADMIN_KEY', 'env-token');
    vi.stubEnv('STEAMHARNESS_AI_SERVER_URL', options.savedServer); vi.stubEnv('STEAMHARNESS_AI_API_KEY', 'env-ai-token');
  }
  const entries = ([['agent', 'bot'], ['assistant', 'bot'], ['workflow', 'workflow'], ['board', 'kanban']] as const).map(([entryId, type]) => ({
    entryId, type, name: entryId, root: entryId, entry: type === 'kanban' ? 'dist/steamharness/entries/board/build/board/index.html' : 'index.ts', configuration: 'configuration.json', ...(type === 'kanban' && options.webApp ? { webApp: { service: 'sample.app' } } : {}),
    ...(entryId === 'agent' && options.folderHistory && { folderContext: true }),
  }));
  let id: string = randomUUID();
  const pkg = { id, name: 'Aggregate test', version: "0.1.0", entries, defaultEntry: 'agent' };
  await writeProjectFixture(path.join(directory, 'package.json'), JSON.stringify(pkg));
  if (Object.hasOwn(options, 'id')) {
    const file = path.join(directory, 'steamharness.json');
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), id: options.id }));
    id = (await readProjectManifestFromDirectory(directory)).projectId;
  }
  await writeFile(path.join(directory, 'config.json'), JSON.stringify({ version: 1 }));
  for (const entry of entries) {
    await mkdir(path.join(directory, entry.root), {recursive:true});
    const filename = path.join(directory, entry.type === 'kanban' ? '.' : entry.root, entry.entry);
    await mkdir(path.dirname(filename), {recursive:true});
    await writeFile(filename, entry.type === 'kanban' ? '<!doctype html><html><head><title>Board</title><link rel="stylesheet" href="board.css"></head><body><script type="module" src="board.js"></script></body></html>' : 'export {};');
    if (entry.type === 'kanban') {
      await writeFile(path.join(path.dirname(filename), 'board.js'), 'document.body.dataset.loaded = "yes";');
      await writeFile(path.join(path.dirname(filename), 'board.css'), 'body { color: teal; }');
    }
    await writeFile(path.join(directory, entry.root, 'configuration.json'), JSON.stringify(entry.entryId === options.restrictedEntry
      ? { version: 2, fields: [{ name: 'mode', type: 'string' }], profilePolicy: { version: 1, defaultProfileKey: 'ask', manageMinimumRole: 'developer', profiles: [
        { key: 'ask', name: 'Ask', minimumRole: 'guest', fixedValues: { mode: 'ask' } },
        { key: 'build', name: 'Build', minimumRole: 'developer', fixedValues: { mode: 'build' } },
      ] } }
      : { version: 1, fields: [{ name: 'label', type: 'string' }] }));
  }
  const projects: Project[] = entries.map(entry => ({ id, entryId: entry.entryId, name: entry.name, aggregateName: pkg.name, entries, defaultEntry: 'agent', entryRoot: path.join(directory, entry.root), folderPath: directory, uri: '', projectType: entry.type, fields: [], entrypoints: entry.type === 'workflow' ? [{ id: 'operation', title: 'Operation', fields: [] }] : [], ...(entry.type === 'workflow' ? { defaultEntrypoint: 'operation' } : entry.type === 'kanban' ? { kanban: { artifactDir: 'dist/steamharness/entries/board/build/board', entry: 'index.html', ...(options.webApp ? { webApp: { service: 'sample.app' } } : {}) } } : {}) }));
  if (options.submission) projects.find(item=>item.projectType==='workflow')!.entrypoints[0]!.fields = [
    {name:'payload',type:'string',format:'json',flag:'--submission',required:true},
  ];
  if (options.botSettings) projects[0].tools = [{ name: 'bot_vars', enabled: true, autoApprove: true }];
  if (options.inputQueue) projects[0].conversation = { inputQueue: { enabled: true } };
  if (options.permissionDefault) projects[0].fields.push({
    name: 'permissionPolicy', flag: '--permission-policy', type: 'string', control: 'select', panel: 'quick',
    userSetting: { key: 'agent.permissionPolicy', mode: 'default' },
    options: [{ value: 'read-only', label: 'Read only' }, { value: 'workspace', label: 'Workspace' }, { value: 'auto', label: 'Auto approve' }],
  });
  const storage = temporaryRuntimePersistence(history, 'agent');
  for (const session of options.localHistory ?? options.folderHistory ?? []) {
    const lease = await storage.acquire(session.agentOwnerId ?? session.id);
    try { await lease.write(encodeSession(session, 0)); } finally { await lease.close(); }
  }
  if (options.recovery) projects[0].conversation = { recovery: { enabled: true, startup: options.recovery } };
  if (options.durable) projects[0].conversation = { ...projects[0].conversation, engine: 'agent', durable: { enabled: true } };
  if (options.credentials) {
    projects[0].conversation = { ...projects[0].conversation, engine: 'agent' };
    if (!options.credentials.legacy) Object.assign(projects[0], { runtime: { botCredentialInputVersion: 1, botCredentialUseVersion: 1, ...(options.botSettingsChildren && { botSettingsChildVersion: 1 }) } });
  }
  const active = new Map<string, { runId?: string; emit(event: Record<string, unknown>): void; finish(report: Report): void }>();
  const resolveLiveInput = vi.fn(async (runId: string, input: ResolvedInput) => {
    const target = [...active.values()].find(operation => operation.runId === runId);
    target?.emit({ type: 'user_input_resolved', ...input, values: { status: input.values.status } });
  });
  const runtime: Runtime = { available: true, inspect: vi.fn(async () => options.fail ? ({ projects: [], errors: ['Runtime unavailable'] }) : ({ projects, errors: [] })), resolveParams: vi.fn(async () => ({})),
    run: vi.fn(async (request: Run, emit: (event: Record<string, unknown>) => void) => new Promise<Report>(finish => active.set(request.project.entryId, { runId: request.runId, emit, finish }))),
    resolveLiveInput,
    cancel: vi.fn(runId => { for (const operation of active.values()) if (operation.runId === runId) operation.finish({ status: 'aborted' }); }),
    dispose: vi.fn(() => { for (const operation of active.values()) operation.finish({ status: 'aborted' }); }),
    uploadFiles: vi.fn(async () => []), readFile: vi.fn(), deleteFiles: vi.fn(), cancelConversation: vi.fn(), deleteConversation: vi.fn(),
  };
  const folderBot = options.folderHistory && { id: randomUUID(), directory, projectId: id, background: true, permissionCeiling: options.credentials?.ceiling ?? 'read-only' };
  const host = folderBot || options.connection || options.credentials || options.platform !== undefined ? { surface: 'editor' as const, platform: options.platform, connection: options.connection, folderBot,
    ...(options.credentials && { ...(options.credentials.previewKey ? { localBotCredentials: true as const, botCredentialPreviewKey: options.credentials.previewKey } : { backgroundBotCredentials: true as const }),
      localBotCredentialStructured: true as const, localBotCredentialUse: true as const, userSettings: { agent: { permissionPolicy: options.credentials.policy ?? 'workspace' } } }) } : undefined;
  const open = async () => { const app = await startWebServer({ projectDir: directory, dataDir: history, runtime, onWebAppConfigurationChanged: options.configurationChanged, host, botCredentialHost: options.credentials?.host }); apps.push(app); return app; };
  let app = await open();
  const post = (entryId: string, message: object, headers = {}) => fetch(`${app.origin}/entries/${entryId}/api/message`, { method: 'POST', headers: { Authorization: `Bearer ${new URLSearchParams(new URL(app.url).hash.slice(1)).get('session')}`, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(message) });
  const call = async (entryId: string, message: object) => {
    const response = await post(entryId, message);
    if (!response.headers.get('content-type')?.includes('application/json')) {
      const recovery = await fetch(`${app.origin}/entries/${entryId}/api/retry`, { method: 'POST', headers: { Authorization: `Bearer ${new URLSearchParams(new URL(app.url).hash.slice(1)).get('session')}` } });
      throw new Error(`Entry fixture failed to start: ${JSON.stringify(await recovery.json())}`);
    }
    const body = await response.json(); expect(response.status, JSON.stringify(body)).toBe(200); return body.messages[0];
  };
  return { directory, entries, runtime, active, storage, post, call, resolveLiveInput, state: (entryId: string) => call(entryId, { type: 'ready' }), get app() { return app; }, async reopen() { await app.close(); apps.splice(apps.indexOf(app), 1); app = await open(); } };
}

it('admits Web Bot credentials only through its authorized Studio preview', async () => {
  const previewKey = 'd'.repeat(64), host = vi.fn<BotCredentialHost>(async () => 'managed');
  const f = await fixture({ credentials: { host, previewKey } });
  const mount = { 'x-steamharness-preview-mount': `/p/${'a'.repeat(43)}` };
  const proof = { 'x-steamharness-preview-credential': previewKey };
  for (const headers of [{}, mount, proof, { ...mount, 'x-steamharness-preview-credential': 'e'.repeat(64) }]) {
    expect((await f.post('agent', { type: 'bot-credentials-manage' }, headers)).status).toBe(400);
  }
  expect(host).not.toHaveBeenCalled();
  expect((await f.post('agent', { type: 'bot-credentials-manage' }, { ...mount, ...proof })).status).toBe(200);
  expect(host).toHaveBeenCalledExactlyOnceWith('agent', { action: 'manage' }, expect.any(AbortSignal));
  const sent = await f.post('agent', { type: 'send', text: 'Use my saved credential', attachments: [], params: {} }, { ...mount, ...proof });
  expect(sent.status).toBe(200);
  expect(await sent.text()).not.toContain(previewKey);
  await vi.waitFor(() => expect(f.runtime.run).toHaveBeenCalledOnce());
  expect(vi.mocked(f.runtime.run).mock.calls[0][0].allowBotCredentialInput).toBe(true);
  f.active.get('agent')?.finish({ status: 'success' });
});

it.each(['disabled', 'manual', 'automatic'] as const)('settles interrupted IM history using %s recovery without replaying from a history read', async recovery => {
  const conversationId = randomUUID(), requestId = randomUUID();
  const f = await fixture({ recovery: recovery === 'disabled' ? undefined : recovery, folderHistory: [{ id: conversationId, title: 'IM', origin: 'host',
    activeRunId: requestId, messages: [{ id: requestId, runId: requestId, args: ['--message', 'hello'], role: 'assistant', content: '', status: 'running' }] }] });
  const turn = (action: string) => f.app.hostTurn('agent', { conversationId, requestId, action });
  const previousOwner = await f.storage.acquire(conversationId);
  try { await expect(turn('turn')).rejects.toThrow(); } finally { await previousOwner.close(); }
  if (recovery === 'disabled') {
    expect(await turn('turn')).toMatchObject({ status: 'aborted' });
    expect((await f.storage.list('conversation'))[0].messages[0].value.status).toBe('aborted');
  } else if (recovery === 'manual') {
    expect(await turn('turn')).toMatchObject({ status: 'paused' });
  } else {
    expect(await turn('turn')).toMatchObject({ status: 'running', recovering: true });
  }
  expect(f.runtime.run).not.toHaveBeenCalled();
  if (recovery === 'automatic') {
    await turn('recover');
    await vi.waitFor(() => expect(f.runtime.run).toHaveBeenCalledOnce());
    expect(await turn('turn')).not.toHaveProperty('recovering', true);
  }
});

it.each(['ask','send'])('only ties foreground Bot requests to the caller lifetime (%s)', async type => {
  const f = await fixture({inputQueue:true});
  const stop = new AbortController(), requestId = randomUUID(), sessionId = randomUUID();
  const query = {projectId:f.app.project.id,entryId:'agent',sourceEntryId:'assistant',sourceRunId:'turn',sourceConversationId:'source',actor:{isSystemAdmin:false},action:'bot' as const};
  const input = {type,sessionId,requestId,params:{},text:'hello',mode:'followUp'};
  await f.app.invokeEntry({...query,input,abortSignal:stop.signal});
  await vi.waitFor(()=>expect(f.active.has('agent')).toBe(true));
  await expect(f.app.invokeEntry({...query,input:{...input,sessionId:randomUUID()}})).rejects.toThrow(/another conversation/);
  expect(f.runtime.run).toHaveBeenCalledOnce();
  const queuedId = randomUUID();
  await f.app.invokeEntry({...query,input:{...input,type:'send',requestId:queuedId,text:'queued'}});
  await f.app.invokeEntry({...query,input:{type:'stop',sessionId,requestId:queuedId}});
  expect(f.runtime.cancel).not.toHaveBeenCalled();
  expect(await f.app.invokeEntry({...query,input:{type:'snapshot',sessionId}})).toMatchObject({state:{queue:[],running:true}});
  stop.abort();
  if (type === 'ask') await vi.waitFor(()=>expect(f.runtime.cancel).toHaveBeenCalledWith(requestId));
  else {
    expect(f.runtime.cancel).not.toHaveBeenCalled();
    f.active.get('agent')!.finish({status:'success',output:{items:[]}});
  }
});

it('keeps a standard hosted Bot conversation read-only for Web clients across restarts', async () => {
  const f = await fixture({ platform: false });
  const conversationId = randomUUID(), requestId = randomUUID(), clientId = randomUUID();
  const hostTurn = (input: object) => f.app.hostTurn('agent', { conversationId, requestId, ...input });
  const select = (id: string) => f.call('agent', { type: 'navigate', clientId, id, requestId: 1, updates: [] });
  await hostTurn({ action: 'ensure', title: 'IM history' });
  const query = {projectId:f.app.project.id,entryId:'agent',sourceEntryId:'assistant',sourceRunId:'turn',sourceConversationId:'source',actor:{isSystemAdmin:false}};
  const listed = await f.app.invokeEntry({...query,action:'bot',input:{type:'list'}});
  expect(JSON.stringify(listed)).not.toContain(conversationId);
  for (const type of ['snapshot','open','stop']) await expect(f.app.invokeEntry({...query,action:'bot',input:{type,sessionId:conversationId}})).rejects.toThrow(/IM/);
  const fromRun={...query,sourceEntryId:'workflow',action:'bot' as const};
  expect(JSON.stringify(await f.app.invokeEntry({...fromRun,input:{type:'list'}}))).not.toContain(conversationId);
  for (const type of ['snapshot','open','stop']) await expect(f.app.invokeEntry({...fromRun,input:{type,sessionId:conversationId}})).rejects.toThrow(/IM/);
  const first = await f.state('agent');
  expect(first.activeId).not.toBe(conversationId);
  await select(conversationId);
  expect(await f.call('agent', { type: 'ready', clientId })).toMatchObject({
    activeId: conversationId, conversationAccess: { readOnly: true, reason: 'host' },
    sessions: expect.arrayContaining([expect.objectContaining({ id: conversationId, origin: 'host' })]),
  });
  for (const message of [{ type: 'send', text: 'edit from Web' }, { type: 'retry', messageId: requestId }, { type: 'session-action', action: 'delete', id: conversationId }]) {
    const response = await f.post('agent', { ...message, sessionId: conversationId, clientId });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ message: 'Read-only IM history. Continue this conversation in IM.' });
  }
  await hostTurn({ action: 'submit', text: 'sent via IM' });
  await vi.waitFor(() => expect(f.active.has('agent')).toBe(true));
  f.active.get('agent')!.finish({ status: 'success', output: { items: [] } });
  await vi.waitFor(async () => expect(await hostTurn({ action: 'turn' })).toMatchObject({ status: 'success' }));
  await f.reopen();
  const history = await select(conversationId);
  expect(history).toMatchObject({ activeId: conversationId, conversationAccess: { readOnly: true, reason: 'host' } });
  expect(history.sessions.find((session: ConversationSession) => session.id === conversationId)).toMatchObject({
    origin: 'host', messages: [expect.objectContaining({ role: 'user', content: 'sent via IM' }), expect.objectContaining({ role: 'assistant', status: 'success' })],
  });
});

it.each([false, true])('offers non-blocking, turn-bound credential capture (folder Bot: %s)', async folder => {
  let save!: (status: 'saved') => void, cancel!: () => void;
  const nativeResult = new Promise<'saved'>(resolve => { save = resolve; });
  const cancelled = new Promise<void>(resolve => { cancel = resolve; });
  const native = vi.fn<BotCredentialHost>(async (_entry, _action, signal) => {
    signal?.addEventListener('abort', cancel, { once: true });
    return nativeResult;
  });
  const f = await fixture({ ...(folder && { folderHistory: [] }), credentials: { host: native } });
  const conversationId = randomUUID(), requestId = randomUUID(), pendingId = 'capture:fixture';
  const call = (action: string, input: object = {}) => f.app.hostTurn('agent', { action, conversationId, requestId, ...input });
  expect(await call('turn')).toMatchObject({ status: 'missing', credentialMode: 'capture-and-use', backgroundCredentialProtocolVersion: 1 });
  if (!folder) expect(await f.state('agent')).toMatchObject({ botCredentials: false });
  await call('submit', { text: 'Please save the fixture credential', allowBotCredentials: true });
  await vi.waitFor(() => expect(f.active.has('agent')).toBe(true));
  expect(f.runtime.run).toHaveBeenCalledWith(expect.objectContaining({ allowBotCredentialInput: true, allowBotCredentialStructured: true, allowBotCredentialUse: true }), expect.any(Function));

  const request: InputRequest = { requestId: pendingId, nodeName: 'credential-input-node', title: 'fixture-only-desc', params: [],
    credential: { kind: 'structured', name: 'fixture-alias', fields: ['fieldA', 'fieldB'] } };
  f.active.get('agent')!.emit({ type: 'user_input_requested', ...request });
  const turn = await call('turn');
  expect(turn).toMatchObject({ messageId: requestId, pending: { id: pendingId, kind: 'bot-credential' } });
  expect(JSON.stringify(turn)).not.toMatch(/fixture-only-desc|fixture-alias|fieldA|fieldB/);
  await expect(call('resolve', { messageId: requestId, pendingId, values: { status: 'saved', value: 'should-not-pass' } })).rejects.toThrow(/local Studio/);
  await expect(call('credential', { pendingId, allowBotCredentials: true, values: { status: 'saved' } })).rejects.toThrow();
  const response = await f.post('agent', { type: 'bot-credential-input', sessionId: conversationId, messageId: requestId, requestId: pendingId });
  expect(response.status).toBe(folder ? 404 : 400);
  expect(await call('credential', { pendingId })).toEqual({ status: 'unavailable' });
  expect(await call('credential', { pendingId: 'other', allowBotCredentials: true })).toEqual({ status: 'changed' });
  expect(native).not.toHaveBeenCalled();

  const ask = () => call('credential', { pendingId, allowBotCredentials: true });
  expect(await ask()).toEqual({ status: 'waiting' });
  expect(await ask()).toEqual({ status: 'waiting' });
  expect(native).toHaveBeenCalledExactlyOnceWith('agent', { action: 'capture', slot: request.credential }, expect.any(AbortSignal), { conversationId, requestId });
  if (folder) {
    expect(await call('stop')).toEqual({ status: 'stopped' });
    await cancelled;
  }
  save('saved');
  if (folder) {
    expect(await ask()).toEqual({ status: 'unavailable' });
    expect(f.resolveLiveInput).not.toHaveBeenCalled();
  } else {
    await vi.waitFor(() => expect(f.resolveLiveInput).toHaveBeenCalledExactlyOnceWith(requestId, expect.objectContaining({ requestId: pendingId, values: { status: 'saved' } })));
    expect(await ask()).toEqual({ status: 'changed' });
  }
});

it.each(['read-only', 'workspace', 'auto', 'folder-ceiling'] as const)('applies %s policy to hosted credential queries', async mode => {
  const native = vi.fn<BotCredentialHost>(async (_entry, action) => action.action === 'use' && action.approval?.mode === 'reuse'
    ? 'approval-required' : { status: 'ok', data: { account: 'fixture-account' } });
  const f = await fixture({ ...(mode === 'folder-ceiling' && { folderHistory: [] }), credentials: {
    host: native, policy: mode === 'folder-ceiling' ? 'auto' : mode, ceiling: 'workspace',
  } });
  const conversationId = randomUUID(), requestId = randomUUID(), pendingId = 'use:fixture';
  const call = (action: string, input: object = {}) => f.app.hostTurn('agent', { action, conversationId, requestId, ...input });
  await call('submit', { text: 'Query the fixture', allowBotCredentials: true });
  await vi.waitFor(() => expect(f.active.has('agent')).toBe(true));
  const use = parseBotCredentialUse({ name: 'fixture-alias', connector: 'host', operation: 'fixture.read', args: { account: 'fixture-account' } });
  f.active.get('agent')!.emit({ type: 'user_input_requested', requestId: pendingId, nodeName: 'fixture', title: 'fixture', params: [], credentialUse: use, metadata: { credentialUsePolicy: 'auto' } });
  expect(await call('credential', { pendingId, allowBotCredentials: true })).toEqual({ status: 'processing' });
  await vi.waitFor(() => expect(f.resolveLiveInput).toHaveBeenCalledExactlyOnceWith(requestId, expect.objectContaining({ values: mode === 'read-only'
    ? { status: 'failed', reason: 'blocked-policy' } : { status: 'ok', data: { account: 'fixture-account' } } })));
  expect(native.mock.calls.map(([, action]) => action.action === 'use' && action.approval?.mode)).toEqual(mode === 'read-only' ? [] : mode === 'auto' ? ['auto'] : ['reuse', 'prompt']);
  expect(JSON.stringify(await call('turn'))).not.toMatch(/fixture-alias|fixture-account/);
});

it.each([false, true])('does not derive secure turn authority from a late request or an older SDK (legacy: %s)', async legacy => {
  const native = vi.fn<BotCredentialHost>(async () => 'saved');
  const f = await fixture({ credentials: { host: native, legacy } });
  const conversationId = randomUUID(), requestId = randomUUID(), pendingId = 'capture:fixture';
  const call = (action: string, input: object = {}) => f.app.hostTurn('agent', { action, conversationId, requestId, ...input });
  await call('submit', { text: 'A regular IM turn', ...(legacy && { allowBotCredentials: true }) });
  await vi.waitFor(() => expect(f.active.has('agent')).toBe(true));
  expect(vi.mocked(f.runtime.run).mock.calls[0][0].allowBotCredentialInput).toBeUndefined();
  f.active.get('agent')!.emit({ type: 'user_input_requested', requestId: pendingId, nodeName: 'fixture', title: 'fixture', params: [], credential: { name: 'fixture', kind: 'api-key' } });
  expect(await call('credential', { pendingId, allowBotCredentials: true })).toEqual({ status: 'unavailable' });
  expect(native).not.toHaveBeenCalled();
});

it('announces restricted entries before account connection and restores Build only after a verified role', async () => {
  const plain = await fixture({ platform: true });
  expect(plain.app.restrictedConfigurationEntries).toEqual([]);
  const f = await fixture({ platform: true, restrictedEntry: 'assistant' });
  expect(f.app.restrictedConfigurationEntries).toEqual(['assistant']);
  const profiles = async () => (await f.state('assistant')).configurations.configurations.map((profile: { profileKey: string }) => profile.profileKey);
  expect(await profiles()).toEqual(['ask']);
  let role = 'developer';
  const originalFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const address = String(input);
    if (!address.startsWith('https://roles.invalid/')) return originalFetch(input, init);
    return Promise.resolve(Response.json({ errCode: 0, data: address.endsWith('/api/auth/me')
      ? { profile: { userId: 'alice', email: null, displayName: 'Alice' } } : { access: { effectiveRole: role } } }));
  });
  const connection = { serverUrl: 'https://roles.invalid', accessToken: 'test-project-token' };
  await f.app.setHostConnection(connection);
  expect(await profiles()).toEqual(['ask', 'build']);
  role = 'guest';
  expect(await profiles()).toEqual(['ask']);
  await f.app.setHostConnection(undefined);
  expect(await profiles()).toEqual(['ask']);
  expect(f.app.restrictedConfigurationEntries).toEqual(['assistant']);
});

it('rechecking a signed-in board keeps its mounted view but changing account invalidates the proof', async () => {
  const fetcher = globalThis.fetch;
  const connection = { serverUrl:'https://settings-view.invalid',accessToken:'profile-one' };
  vi.spyOn(globalThis,'fetch').mockImplementation((input,init)=>{
    if (!String(input).startsWith(connection.serverUrl+'/')) return fetcher(input,init);
    const userId = new Headers(init?.headers).get('authorization') === 'Bearer profile-one' ? 'alice' : 'bob';
    return Promise.resolve(Response.json({errCode:0,data:{profile:{userId,email:null,displayName:userId}}}));
  });
  const f = await fixture({platform:true,connection});
  const board = await f.state('board');
  const viewId = randomUUID(), clientId = randomUUID();
  const mounted = await f.call('board',{type:'kanban-bridge',clientId,nonce:board.kanban.preview.nonce,
    call:{operation:'entries.workflow',requestId:randomUUID(),input:{action:'mount',entryId:'workflow',mode:'workspace',viewId}}});
  const html = await (await fetch(new URL(mounted.value.url,f.app.url),{headers:{'sec-fetch-dest':'iframe'}})).text();
  const proof = /"proof":"([a-f0-9-]+)"/.exec(html)![1];
  const read = () => f.post('board',{type:'kanban-workflow-native',clientId,viewId,proof,requestId:randomUUID(),message:{type:'ready'}});
  expect((await read()).status).toBe(200);
  await f.call('board',{type:'verify'});
  expect((await f.state('board')).kanbanViewRevision).toBe(board.kanbanViewRevision);
  expect((await read()).status).toBe(200);
  await f.app.setHostConnection({...connection,accessToken:'profile-two'});
  expect((await f.state('board')).kanbanViewRevision).toBeGreaterThan(board.kanbanViewRevision);
  expect((await read()).status).toBe(400);
});

it('shows the hosted recovery document in an iframe while keeping recovery APIs and foreign origins blocked', async () => {
  const f = await fixture({ fail: true, platform: true });
  const url = f.app.origin + '/entries/board/';
  const headers = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'iframe' };
  const response = await fetch(url, { headers });
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('This entry could not start');
  expect((await fetch(url, { headers: { ...headers, Origin: 'https://outside.invalid' } })).status).toBe(403);
  expect((await fetch(url + 'api/retry', { method: 'POST', headers })).status).toBe(403);
  expect((await fetch(url, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403);
  expect((await fetch(url + 'api/retry', { method: 'POST' })).status).toBe(401);
  const session = new URL(f.app.url).hash.slice('#session='.length);
  const retry = await fetch(url + 'api/retry', { method: 'POST', headers: { Authorization: 'Bearer ' + session } });
  expect(retry.status).toBe(200);
  expect(await retry.json()).toMatchObject({ ready: false, message: 'Runtime unavailable' });
  const standalone = await fixture({ fail: true });
  expect((await fetch(standalone.app.origin + '/entries/board/', { headers })).status).toBe(403);
});

it('invalidates the old Web application origin and publishes the selected entry configuration', async () => {
  const changed: Array<{ entryId: string; configuration: any }> = [];
  const f = await fixture({ webApp: true, configurationChanged: (entryId, configuration) => changed.push({ entryId, configuration }) });
  await f.app.setHostWebApps({ board: { service: 'sample.app', apiBaseUrl: 'https://service.invalid/api', bootstrap: { token: 'old-scope' } } });
  const before = await f.state('board'), oldUrl = before.kanban.preview.url;
  expect(await (await fetch(oldUrl)).text()).toContain('old-scope');
  await f.call('board', { type: 'project-configuration', call: { action: 'create', revision: before.configurations.revision, name: 'Online', values: { label: 'Online service' } } });
  let state = (await f.state('board')).configurations;
  const online = state.configurations.find((item: any) => item.name === 'Online');
  await f.call('board', { type: 'project-configuration', call: { action: 'save', revision: state.revision, id: online.id, values: { label: 'Online service' } } });
  state = (await f.state('board')).configurations;
  await f.call('board', { type: 'project-configuration', call: { action: 'select', revision: state.revision, id: online.id } });
  expect(f.app.webAppConfigurations.board).toMatchObject({ id: online.id, params: { label: 'Online service' } });
  expect(changed.at(-1)).toMatchObject({ entryId: 'board', configuration: { id: online.id, params: { label: 'Online service' } } });
  await expect(fetch(oldUrl)).rejects.toThrow();
  const next = await f.state('board');
  expect(await (await fetch(next.kanban.preview.url)).text()).not.toContain('old-scope');
  const staleCatalog = await f.post('board', { type: 'kanban-method-state', nonce: before.kanban.preview.nonce,
    clientId: 'old-client', instanceId: 'old-preview', ready: true, configurationId: before.configurations.activeConfigurationId,
    presentation: { mode: 'fullscreen' }, methods: [] });
  expect(staleCatalog.status).toBe(200);
  expect((await staleCatalog.json()).messages).toEqual([]);
  expect((await f.call('board', { type: 'kanban-methods', action: 'list' })).value).toEqual([]);
  expect(await f.call('board', { type: 'kanban-bridge', nonce: before.kanban.preview.nonce,
    requestId: 'stale-operation', call: { operation: 'runtime.getLocale', input: {} } })).toMatchObject({
    ok: false, error: { code: 'KANBAN_BRIDGE_SESSION_INVALID' },
  });
});

it('keeps the current Web application connected when another configuration is saved', async () => {
  const changed = vi.fn();
  const f = await fixture({ webApp: true, configurationChanged: changed });
  const initial = (await f.state('board')).configurations;
  await f.call('board', { type: 'project-configuration', call: { action: 'create', revision: initial.revision, name: 'Online' } });
  let state = (await f.state('board')).configurations;
  const online = state.configurations.find((item: any) => item.name === 'Online');
  await f.call('board', { type: 'project-configuration', call: { action: 'select', revision: state.revision, id: initial.activeConfigurationId } });
  await f.app.setHostWebApps({ board: { service: 'sample.app', apiBaseUrl: 'https://service.invalid/api', bootstrap: { token: 'current-scope' } } });
  const before = await f.state('board'), url = before.kanban.preview.url;
  changed.mockClear();
  await f.call('board', { type: 'project-configuration', call: { action: 'save', revision: before.configurations.revision, id: online.id, values: { label: 'Updated online service' } } });
  state = (await f.state('board')).configurations;
  await f.call('board', { type: 'project-configuration', call: { action: 'save', revision: state.revision, id: state.activeConfigurationId, values: state.configurations.find((item: any) => item.id === state.activeConfigurationId).values } });
  expect(changed).not.toHaveBeenCalled();
  expect((await f.state('board')).kanban.preview.url).toBe(url);
  expect(await (await fetch(url)).text()).toContain('current-scope');
});

it('serves mixed and repeated entry types through one host and isolates drafts, configuration and restored sessions', async () => {
  const f = await fixture();
  expect((await fetch(f.app.origin, { redirect: 'manual' })).headers.get('location')).toBe('/entries/agent/');
  expect((await fetch(`${f.app.origin}/entries/missing/`)).status).toBe(404);
  const a = await f.state('agent'), b = await f.state('assistant');
  expect(a.aggregate.entries.map((entry: any) => entry.entryId)).toEqual(f.entries.map(entry => entry.entryId));
  expect(a.project.id).toBe(b.project.id); expect(a.project.entryId).toBe('agent'); expect(b.project.entryId).toBe('assistant');
  await f.call('agent', { type: 'draft', text: 'Agent draft', attachments: [] });
  await f.call('assistant', { type: 'draft', text: 'Assistant draft', attachments: [] });
  await f.call('agent', { type: 'project-configuration', call: { action: 'save', revision: a.configurations.revision, id: a.configurations.activeConfigurationId, values: { label: 'Only agent' } } });
  expect((await f.state('assistant')).configurations.configurations[0].values).toEqual({ STEAMHARNESS_BOT_MEMORY_ENABLED: true });
  expect((await f.post('assistant', { type: 'draft', applicationId: `${a.project.id}:agent`, text: 'Wrong entry', attachments: [] })).ok).toBe(false);
  await f.reopen();
  const restoredA = await f.state('agent'), restoredB = await f.state('assistant');
  expect(JSON.stringify(restoredA)).toContain('Agent draft'); expect(JSON.stringify(restoredA)).not.toContain('Assistant draft');
  expect(JSON.stringify(restoredB)).toContain('Assistant draft'); expect(JSON.stringify(restoredB)).not.toContain('Agent draft');
  expect(restoredA.configurations.configurations[0].values).toEqual({ label: 'Only agent', STEAMHARNESS_BOT_MEMORY_ENABLED: true });
  expect((await f.state('board')).project.projectType).toBe('kanban');
});

it.each(['workflow', 'board', 'agent'])('reloads the project from %s, rereads the declaration and keeps persisted drafts', async entryId => {
  const f = await fixture(), initial = await f.state(entryId), board = await f.state('board');
  await f.call('agent', { type: 'draft', text: 'Keep my Bot draft', attachments: [] });
  await f.call('workflow', { type: 'workflow-draft', entrypointId: 'operation', inputMode: 'raw', rawArgs: '["keep"]' });
  const manifestPath = path.join(f.directory, 'steamharness.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await writeFile(manifestPath, JSON.stringify({ ...manifest, name: 'Reloaded name' }));
  const url = new URL(f.app.url);
  expect((await fetch(`${url.origin}/entries/${entryId}/api/message`, { method: 'POST', body: '{"type":"project-reload"}' })).status).toBe(401);
  expect((await f.state(entryId)).aggregate.name).toBe('Aggregate test');
  expect(await f.call(entryId, { type: 'project-reload' })).toEqual({ type: 'project-reloaded' });
  expect(f.app.url).toBe(url.href);
  const refreshed = await f.state(entryId);
  expect(refreshed.serverInstanceId).not.toBe(initial.serverInstanceId);
  expect(refreshed.aggregate.name).toBe('Reloaded name');
  expect((await f.state('board')).kanban.preview.nonce).not.toBe(board.kanban.preview.nonce);
  expect((await f.state('workflow')).drafts.operation.rawArgs).toBe('["keep"]');
  expect(JSON.stringify(await f.state('agent'))).toContain('Keep my Bot draft');
});

it('keeps the existing host on invalid declarations and can retry after they are fixed', async () => {
  const f = await fixture(), before = await f.state('agent');
  const manifestPath = path.join(f.directory, 'steamharness.json'), manifest = await readFile(manifestPath, 'utf8');
  await writeFile(manifestPath, '{');
  const invalid = await f.post('agent', { type: 'project-reload' });
  expect(invalid.status).toBe(400);
  expect((await invalid.json()).message).toBeTruthy();
  expect(f.runtime.dispose).not.toHaveBeenCalled();
  expect((await f.state('agent')).serverInstanceId).toBe(before.serverInstanceId);
  await writeFile(manifestPath, manifest);
  expect(await f.call('agent', { type: 'project-reload' })).toEqual({ type: 'project-reloaded' });
});

it('allows exactly one Studio runtime handoff when every entry is idle', async () => {
  const f = await fixture();
  expect(f.app.beginRuntimeRefresh()).toBe(true);
  expect(f.app.beginRuntimeRefresh()).toBe(false);
});

it('does not reload any entry while another entry is running or waiting for approval', async () => {
  const f = await fixture(), before = await f.state('board');
  await f.call('workflow', { type: 'workflow-run', entrypointId: 'operation', params: {} });
  await vi.waitFor(() => expect(f.active.has('workflow')).toBe(true));
  const rejectReload = async () => {
    expect(f.app.beginRuntimeRefresh()).toBe(false);
    const reply = await f.post('board', { type: 'project-reload' });
    expect(reply.status).toBe(400);
    expect((await reply.json()).message).toContain('busy or waiting for input');
    expect((await f.state('board')).serverInstanceId).toBe(before.serverInstanceId);
    expect(f.runtime.cancel).not.toHaveBeenCalled();
    expect(f.runtime.dispose).not.toHaveBeenCalled();
  };
  await rejectReload();
  f.active.get('workflow')!.finish({ status: 'waiting_for_input', pendingUserInput: { requestId: 'gate', nodeName: 'gate', title: 'Approve?', params: [] } });
  await vi.waitFor(async () => expect((await f.state('workflow')).occupiedRun?.status).toBe('waiting_for_input'));
  await rejectReload();
});

it('reloads a durable Bot with a completed reply while its worker is still available', async () => {
  const f = await fixture({ durable: true, recovery: 'manual' });
  const before = await f.state('agent');
  const sessionId = before.activeId;
  await f.call('agent', { type: 'send', sessionId, text: 'First', params: {}, attachments: [] });
  await vi.waitFor(() => expect(f.active.get('agent')).toBeDefined());
  const worker = f.active.get('agent')!;
  const state: AgentSessionSnapshot = { version: 1, ownerId: 'fixture-owner', revision: 1, conversationId: 1, foreground: false,
    backgroundCount: 0, epoch: 0, configuration: { version: 0, provider: 'fixture', model: 'model', effort: 'off' },
    prompt: { hash: 'digest', version: 1 }, plan: { version: 0, items: [] }, tasks: [], history: [], contexts: [], receipts: [],
    records: [], usage: [], conversations: [{ id: 1, title: 'Main', background: false }], turns: [] };
  const publish = (snapshot: AgentSessionSnapshot) => worker.emit({ type: 'node_chunk', chunk: { type: 'output_item_start',
    item: { id: 'agent-session', content: snapshot, metadata: { kind: 'agent-session' } } } });
  const rejectReload = async () => {
    expect(f.app.beginRuntimeRefresh()).toBe(false);
    const reply = await f.post('board', { type: 'project-reload' });
    expect(reply.status).toBe(400);
    expect((await reply.json()).message).toContain('busy or waiting for input');
    expect(f.runtime.dispose).not.toHaveBeenCalled();
  };

  publish(state);
  await rejectReload();
  const turn = { requestId: `${worker.runId}:agent:build`, conversationId: 1, prompt: 'First', mode: 'reject' as const,
    status: 'placed' as const, epoch: 0, entryId: 1, items: [] };
  publish({ ...state, revision: 2, foreground: true, turns: [turn] });
  await rejectReload();
  const completed: AgentSessionSnapshot['turns'][number] = { ...turn, status: 'done', answerId: 2,
    items: [{ id: 'first-result', title: 'Output', content: 'Completed reply', contentType: 'markdown' }] };
  const queued = { ...turn, requestId: 'later-input', mode: 'followUp' as const, status: 'queued' as const, entryId: undefined };
  publish({ ...state, revision: 3, turns: [completed, queued] });
  await rejectReload();

  publish({ ...state, revision: 4, turns: [completed] });
  const approval = { requestId: 'approval', nodeName: 'gate', title: 'Approve?', params: [], metadata: { type: 'tool-approval', live: true } };
  worker.emit({ type: 'user_input_requested', ...approval });
  await rejectReload();
  worker.emit({ type: 'user_input_resolved', requestId: approval.requestId, nodeName: approval.nodeName, values: {}, submittedAt: new Date().toISOString() });
  publish({ ...state, revision: 5, turns: [completed] });
  const settled = await f.state('agent');
  expect(settled.running).toBe(false);
  expect(settled.sessions.find((session: ConversationSession) => session.id === sessionId).messages.at(-1))
    .toMatchObject({ status: 'success', content: 'Completed reply' });
  expect(await f.call('board', { type: 'project-reload' })).toEqual({ type: 'project-reloaded' });
  const reloaded = await f.state('agent');
  expect(reloaded.serverInstanceId).not.toBe(before.serverInstanceId);
  expect(reloaded.sessions.find((session: ConversationSession) => session.id === sessionId).messages.at(-1))
    .toMatchObject({ status: 'success', content: 'Completed reply' });
});

it('waits for an ordinary Web request to finish before reloading an idle project', async () => {
  const f = await fixture();
  const configurations = f.app.configurations!;
  const originalRefresh = configurations.refresh.bind(configurations);
  const refresh = vi.spyOn(configurations, 'refresh');
  let finish!: () => void;
  const pendingRead = new Promise<void>(resolve => { finish = resolve; });
  refresh.mockImplementationOnce(async () => {
    await pendingRead;
    return originalRefresh();
  });
  const reading = f.state('agent');
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  const reloading = f.post('board', { type: 'project-reload' });
  try {
    expect(await Promise.race([reloading, new Promise(resolve => setTimeout(() => resolve('pending'), 100))])).toBe('pending');
  } finally { finish(); }
  await reading;
  const reply = await reloading;
  expect(reply.status).toBe(200);
  expect((await reply.json()).messages).toEqual([{ type: 'project-reloaded' }]);
});

it('allows the host to close while a manual reload fails', async () => {
  const f = await fixture();
  const read = vi.spyOn(await import('@steamharness/project-manifest/node'), 'readProjectManifestFromDirectory');
  let finish!: () => void;
  const pendingRead = new Promise<void>(resolve => { finish = resolve; });
  read.mockImplementationOnce(async () => {
    await pendingRead;
    throw new Error('Invalid project declaration');
  });
  const reloading = f.post('agent', { type: 'project-reload' });
  let closing: Promise<void>;
  try {
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    closing = f.app.close();
  } finally { finish(); }
  try {
    await expect(closing).resolves.toBeUndefined();
    const reply = await reloading;
    expect(reply.status).toBe(400);
    expect(await reply.json()).toMatchObject({ message: 'Invalid project declaration' });
  } finally { apps.splice(apps.indexOf(f.app), 1); }
});

it('keeps parallel entries running while navigating and cancels only the requested entry', async () => {
  const f = await fixture();
  for (const entry of ['agent', 'assistant']) await f.call(entry, { type: 'send', text: entry, params: {}, attachments: [] });
  await vi.waitFor(() => expect(f.active.size).toBe(2));
  await fetch(f.app.entryUrl('board')); await f.state('workflow');
  expect(f.runtime.cancel).not.toHaveBeenCalled();
  await f.call('agent', { type: 'stop' });
  await vi.waitFor(() => expect(f.runtime.cancel).toHaveBeenCalledWith(f.active.get('agent')!.runId));
  expect(f.runtime.cancel).not.toHaveBeenCalledWith(f.active.get('assistant')!.runId);
  f.active.get('assistant')!.finish({ status: 'success', output: { items: [] } });
});

it('keeps a newly admitted Conversation stable while native history refreshes during parameter resolution', async () => {
  const f = await fixture();
  f.app.project.paramResolver = { enabled: true };
  type Resolved = Awaited<ReturnType<Runtime['resolveParams']>>;
  let finish!: (value: Resolved) => void;
  const preparing = new Promise<Resolved>(resolve => { finish = resolve; });
  vi.mocked(f.runtime.resolveParams).mockReturnValueOnce(preparing);
  const sessionId=randomUUID(),requestId=randomUUID();
  const submission = f.app.invokeEntry({ projectId: f.app.project.id, entryId: 'agent', sourceEntryId: 'workflow', actor: { isSystemAdmin: false },
    sourceRunId:'parent',sourceConversationId:'scope',action:'bot',input:{type:'send',sessionId,requestId,text:'hello',params:{},mode:'followUp'} });
  // Attach the rejection handler before forcing the historical refresh.
  const receipt = expect(submission).resolves.toMatchObject({state:{conversationId:sessionId},replies:[{type:'sent',requestId}]});
  await vi.waitFor(() => expect(f.runtime.resolveParams).toHaveBeenCalled());
  await f.state('agent');
  finish({ params: {} });
  await receipt;
  await vi.waitFor(() => expect(f.runtime.run).toHaveBeenCalledTimes(1));
  f.active.get('agent')!.finish({ status: 'success', output: { items: [] } });
});

it('keeps saved cross-entry Kanban and image card URLs inside their owning aggregate mount', async () => {
  const f = await fixture(), state = await f.state('agent'), board = await f.state('board');
  await writeFile(path.join(f.directory, 'card.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const cards = [
    { cardId: 'map', kind: 'kanban', title: 'Saved map', target: { source: 'local', projectId: state.project.id, entryId: 'board', configurationId: board.configurations.activeConfigurationId } },
    { cardId: 'image', kind: 'file', target: { source: 'local', filePath: 'card.svg' } },
  ];
  f.app.controller!.current.messages.push({ id: 'answer', role: 'assistant', content: '', items: cards.map(output => ({
    metadata: { kind: 'agent-part', partType: 'tool' }, content: { status: 'success', tool: 'workflow-ui_present_card', output: { action: 'upsert', ...output } },
  })) });
  const headers = { Authorization: `Bearer ${new URLSearchParams(new URL(f.app.url).hash.slice(1)).get('session')}` };
  for (const card of cards) {
    const preview = await f.call('agent', { type: 'resource', messageId: 'answer', cardId: card.cardId, action: 'inline' });
    expect(preview.url).toMatch(/^\/entries\/agent\/resource\//);
    expect((await fetch(new URL(preview.url, f.app.origin), { headers })).status).toBe(200);
    const data = (await f.call('agent', { type: 'resource-data', id: preview.id })).data;
    const assetUrl = data.kanban?.url ?? data.content;
    expect(assetUrl).toMatch(/^\/entries\/agent\/(?:kanban|resource-assets)\//);
    const asset = await fetch(new URL(assetUrl, f.app.origin), { headers });
    expect(asset.status).toBe(200);
    expect(await asset.text()).toContain(card.cardId === 'map' ? '<title>Board</title>' : '<svg');
    // This was the URL emitted before mount-aware resource previews.
    const unmounted = await fetch(new URL(assetUrl.replace('/entries/agent', ''), f.app.origin), { headers });
    expect(unmounted.status).toBe(404); expect(await unmounted.text()).toBe('Unknown project entry.');
  }
});

it('routes nonce-bound Kanban operations to the aggregate Workflow and streams the native Conversation identity', async () => {
  const f=await fixture();
  const board=await f.state('board'), native=await f.state('agent');
  const nonce=board.kanban.preview.nonce, conversationId=native.activeId;
  const original=vi.mocked(f.runtime.run).getMockImplementation()!;
  vi.mocked(f.runtime.run).mockImplementation(async (request,emit) => request.project.entryId==='workflow'
    ? {status:'success',result:{ok:true,data:{errCode:0,output:{errCode:0,errMessage:'',data:'receipt'}}}} as Report
    : original(request,emit));
  // Read the same controller selected by the native Conversation page.
  const bridge=(operation:string,input:Record<string,unknown>)=>f.call('board',{type:'kanban-bridge',nonce,requestId:randomUUID(),call:{requestId:randomUUID(),operation,input}});
  const reply=await bridge('entries.workflow',{entryId:'workflow',action:'call',entrypointId:'operation',params:{},requestId:'api-call'});
  expect(reply).toMatchObject({type:'kanban-bridge-result',ok:true,value:{data:'receipt'}});
  expect(vi.mocked(f.runtime.run).mock.calls.at(-1)![0]).toMatchObject({entryCall:{entryId:'board'},project:{entryId:'workflow'}});
  await f.call('agent',{type:'send',text:'native text',params:{},attachments:[],requestId:randomUUID()});
  await vi.waitFor(()=>expect(f.active.has('agent')).toBe(true));
  const read=await bridge('conversations.openView',{viewId:'live',entryId:'agent',conversationId});
  expect(read.value.messages[0]).toMatchObject({type:'bot-state',value:{entryId:'agent',conversationId,running:true,messages:[{role:'user',content:'native text'},{role:'assistant',requestId:f.active.get('agent')!.runId}]}});
  const invalid=await f.call('board',{type:'kanban-bridge',nonce:'old',requestId:randomUUID(),call:{requestId:'old',operation:'conversations.openView',input:{viewId:'stale',entryId:'agent',conversationId}}});
  expect(invalid.ok).toBe(false);
  f.active.get('agent')!.finish({status:'success',output:{items:[]}});
});


it('binds the native Workflow document to a page, one run and a one-use ticket', async () => {
  const child=randomUUID(), requestId=randomUUID();
  const f = await fixture({localHistory:[{id:child,title:'Pilot',messages:[
    {id:requestId,role:'assistant',content:'First reply',status:'success'},
    {id:randomUUID(),role:'assistant',content:'Later reply',status:'success'},
  ]}]}), board = await f.state('board');
  const nonce = board.kanban.preview.nonce, clientId = randomUUID(), viewId = randomUUID();
  const bridge = (input: object, page = clientId) => f.call('board', { type: 'kanban-bridge', clientId: page, nonce,
    call: { requestId: randomUUID(), operation: 'entries.workflow', input: { entryId: 'workflow', ...input } } });
  const start = { action: 'start', entrypointId: 'operation', params: {}, requestId: randomUUID() };
  const run = (await bridge(start)).value;
  expect((await bridge(start)).value.id).toBe(run.id);
  expect((await bridge({ action: 'list' })).value.total).toBe(1);
  expect((await bridge({ action: 'mount', mode: 'run', runId: 'missing', viewId })).ok).toBe(false);
  const mounted = await bridge({ action: 'mount', mode: 'run', runId: run.id, viewId });
  const url = new URL(mounted.value.url, f.app.origin);
  const navigation = () => fetch(url, { headers: { 'sec-fetch-dest': 'iframe' } });
  expect((await fetch(url)).status).toBe(404);
  const response = await navigation();
  expect(response.headers.get('content-security-policy')).toContain('sandbox allow-scripts');
  const html = await response.text();
  expect(html).toContain('data-workflow-layout="run"');
  expect(html).not.toContain(new URLSearchParams(new URL(f.app.url).hash.slice(1)).get('session'));
  expect((await navigation()).status).toBe(404);
  const proof = /"proof":"([a-f0-9-]+)"/.exec(html)![1];
  expect(JSON.stringify(mounted)).not.toContain(proof);
  const native = (message: object, options: object = {}) => f.post('board', { type: 'kanban-workflow-native', requestId: randomUUID(), clientId, viewId, proof, message, ...options });
  const ready = { type: 'ready' };
  expect((await native(ready, { proof: randomUUID() })).status).toBe(400);
  expect((await native(ready, { clientId: randomUUID() })).status).toBe(400);
  const state = (await (await native(ready)).json()).messages[0].messages[0];
  expect(state).toMatchObject({ run: { id: run.id }, runs: [], drafts: {} });
  expect(state.configurations).toBeUndefined(); expect(state.account).toBeUndefined();
  expect((await native({ type: 'trace', runId: randomUUID() })).status).toBe(400);
  expect((await native({ type: 'trace', runId: run.id }, { proof: randomUUID() })).status).toBe(400);
  const trace = (await (await native({ type: 'trace', runId: run.id })).json()).messages[0].messages[0];
  expect(trace).toMatchObject({ project: { entryId: 'workflow' }, run: { id: run.id } });
  expect(Object.keys(trace).sort()).toEqual(['project', 'run', 'type']);
  await vi.waitFor(() => expect(f.active.has('workflow')).toBe(true));
  f.active.get('workflow')!.emit({ type: 'entry_presented', runId: run.id, requestId: run.id, card: {
    action: 'upsert', kind: 'bot', title: 'Pilot', conversationId: child, requestId, cardId: 'review',
    target: { projectId: board.project.id, entryId: 'agent', source: 'current' },
  } });
  const click = { type: 'open-entry-card', runId: run.id, cardId: 'review' };
  // Visiting Studio settings refreshes model/permission snapshots even while this document is hidden.
  await f.app.setHostUserSettings({agent:{permissionPolicy:'read-only',models:[]}});
  const refreshed=await native(ready);
  expect(refreshed.status,await refreshed.clone().text()).toBe(200);
  const next=(await refreshed.json()).messages[0].messages[0];
  expect(next.run.id).toBe(run.id);
  expect(next.parameterRevision).toBeGreaterThan(state.parameterRevision);
  const updatedBoard=await f.state('board');
  expect(updatedBoard.kanban.preview.nonce).toBe(nonce);
  // Studio can renew just the delegated AI credential without changing the project principal.
  await f.app.setHostConnection(undefined,{serverUrl:'https://model.invalid',accessToken:'ai-refresh-fixture'});
  const rotated=await f.state('board');
  expect(rotated.authenticationRevision).toBeGreaterThan(updatedBoard.authenticationRevision);
  expect(rotated.kanbanViewRevision).toBe(updatedBoard.kanbanViewRevision);
  expect((await native(ready)).status).toBe(200);
  const inline=await native({...click,type:'preview-entry-card',requestId:randomUUID()});
  const preview=(await inline.json()).messages[0].messages[0].preview;
  expect(preview).toMatchObject({id:child,requestId,content:[{text:'First reply'}]});
  expect(JSON.stringify(preview)).not.toContain('Later reply');
  const opened = await native({ ...click, entryId: 'assistant', conversationId: randomUUID() });
  expect((await opened.json()).messages[0].messages).toEqual([{ type: 'entry-target',
    target: { source: 'local', projectId: board.project.id, entryId: 'agent', conversationId: child,requestId } }]);
  expect((await native(click, { proof: randomUUID() })).status).toBe(400);
  for (const message of [{ ...click, runId: randomUUID() }, { ...click, cardId: 'missing' }, {type:'workflow-run'}, {type:'workflow-select'}, {type:'workflow-output-page',runId:'other'},
    {type:'workflow-resume',id:'other'}, {type:'tool-policy'}, {type:'project-configuration'}]) {
    expect((await native(message)).status).toBe(400);
  }
  expect((await bridge({ action:'unmount', viewId }, randomUUID())).ok).toBe(false);
  expect((await bridge({ action:'unmount', viewId })).ok).toBe(true);
  expect((await native(ready)).status).toBe(400);
  expect((await bridge({ action:'snapshot', runId:run.id })).value.status).toBe('running');
  await bridge({ action:'stop', runId:run.id });
});

it('serves a child Kanban HTML, JavaScript and CSS from aggregate dist over HTTP', async () => {
  const f = await fixture(), state = await f.state('board');
  const headers = { Authorization: `Bearer ${new URLSearchParams(new URL(f.app.url).hash.slice(1)).get('session')}` };
  const htmlUrl = new URL(state.kanban.preview.url, f.app.origin);
  const html = await fetch(htmlUrl, { headers });
  expect(html.status).toBe(200);
  expect(html.headers.get('content-type')).toContain('text/html');
  expect(await html.text()).toContain('src="board.js"');
  for (const [asset, content, mime] of [['board.js', 'dataset.loaded', 'javascript'], ['board.css', 'color: teal', 'text/css']]) {
    const response = await fetch(new URL(asset, htmlUrl), { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain(mime);
    expect(await response.text()).toContain(content);
  }
  expect((await fetch(new URL('steamharness.json', htmlUrl), { headers })).status).toBe(404);
});

it('resolves a native Bot click from the saved reply only and rejects project messages and expired documents', async () => {
  const sessionId = randomUUID(), runId = randomUUID(), clientId = randomUUID(), viewId = randomUUID();
  const f = await fixture({ localHistory: [{ id: sessionId, title: 'Captain', messages: [
    { id: 'reply', role: 'assistant', status: 'success', content: 'Route', items: [
      { id: 'entry-card:flight', metadata: { kind: 'entry-card' }, contentType: 'application/json',
        content: { title: 'Flight', cardId: 'flight', entryId: 'workflow', runId } },
      { id: 'ordinary', metadata: { kind: 'agent-part', partType: 'tool' },
        content: { tool: 'workflow-ui_present_card', status: 'success', output: {
          action: 'upsert', kind: 'kanban', cardId: 'map', target: { source: 'current', entryId: 'board' },
        } } },
    ] },
  ] }] });
  const board = await f.state('board');
  const bridge = (operation: string, input: object) => f.call('board', { type: 'kanban-bridge', clientId,
    nonce: board.kanban.preview.nonce, call: { requestId: randomUUID(), operation, input: { viewId, ...input } } });
  await bridge('conversations.openView', { entryId: 'agent', conversationId: sessionId });
  const send = (message: object) => bridge('conversations.viewMessage', { message });
  const mount = await send({ type: 'view-mount', mountId: 1, mode: 'workspace', ui: {} });
  expect(mount.ok, JSON.stringify(mount.error)).toBe(true);
  const url = new URL(mount.value.at(-1).url, f.app.url);
  const html = await (await fetch(url, { headers: { 'sec-fetch-dest': 'iframe' } })).text();
  const proof = /proof:"([a-f0-9-]+)"/.exec(html)![1];
  const click = { type: 'open-entry-card', sessionId, messageId: 'reply', cardId: 'flight' };
  const native = (message: object, key = proof) => f.post('board', {
    type: 'kanban-native', clientId, viewId, proof: key, requestId: randomUUID(), message,
  });
  expect((await send(click)).ok).toBe(false);
  const trace = { type: 'trace', studioTrace: true, sessionId, messageId: 'reply' };
  expect((await native(trace, randomUUID())).status).toBe(400);
  for (const change of [{ sessionId: randomUUID() }, { messageId: 'missing' }, { runId: randomUUID() }]) {
    expect((await native({ ...trace, ...change })).status).toBe(400);
  }
  const snapshots = (await (await native(trace)).json()).messages[0].messages;
  expect(snapshots).toMatchObject([{ type: 'state', project: { entryId: 'agent' }, activeId: sessionId,
    sessions: [{ id: sessionId, messages: [{ id: 'reply', content: 'Route' }] }] }]);
  expect(Object.keys(snapshots[0].sessions[0]).sort()).toEqual(['id', 'messages', 'title']);
  const result = await native({ ...click, target: { entryId: 'board' } });
  // A signed reference alone is not evidence that the record still exists.
  expect(result.status).toBe(400);
  expect((await native({...click,type:'preview-entry-card'})).status).toBe(400);
  expect((await native(click, randomUUID())).status).toBe(400);
  for (const change of [{ sessionId: randomUUID() }, { messageId: 'missing' }, { cardId: 'map' }, { cardId: 'missing' }]) {
    expect((await native({ ...click, ...change })).status).toBe(400);
  }
  await send({ type: 'view-unmount', mountId: 1 });
  expect((await native(click)).status).toBe(400);
  expect((await native(trace)).status).toBe(400);
});

it('opens only supported user settings from the mounted native Bot document', async () => {
  const f = await fixture(), board = await f.state('board');
  const sessionId = randomUUID(), clientId = randomUUID(), viewId = 'bot-settings';
  const bridge = (operation: string, input: object) => f.call('board', { type: 'kanban-bridge', clientId, nonce: board.kanban.preview.nonce,
    call: { requestId: randomUUID(), operation, input: { viewId, ...input } } });
  expect((await bridge('conversations.openView', { entryId: 'agent', conversationId: sessionId })).ok).toBe(true);
  const send = (message: object) => bridge('conversations.viewMessage', { message });
  const mounted = await send({ type: 'view-mount', mountId: 1, mode: 'conversation', ui: {} });
  const url = new URL(mounted.value.at(-1).url, f.app.url);
  const html = await (await fetch(url, { headers: { 'sec-fetch-dest': 'iframe' } })).text();
  const proof = /proof:"([a-f0-9-]+)"/.exec(html)![1];
  const request = { type: 'open-user-setting', key: 'agent.model' };
  const native = (message: object, options = {}) => f.post('board', {
    type: 'kanban-native', clientId, viewId, proof, requestId: randomUUID(), message, ...options,
  });
  expect((await send(request)).ok).toBe(false);
  expect((await native(request, { proof: randomUUID() })).status).toBe(400);
  expect((await native(request, { clientId: randomUUID() })).status).toBe(400);
  expect((await native({ ...request, key: 'unrelated.setting' })).status).toBe(400);
  for (const key of ['agent.model', 'agent.permissionPolicy']) {
    const reply = await native({ ...request, key, value: 'ignored' });
    expect(reply.status).toBe(200);
    const result = (await reply.json()).messages[0];
    expect(result.type).toBe('kanban-native-result');
    expect(result.messages).toEqual([{ type: request.type, key }]);
    expect((await native({ ...request, key, sessionId: randomUUID() })).status).toBe(400);
  }
  await send({ type: 'view-unmount', mountId: 1 });
  expect((await native(request)).status).toBe(400);
});

it('discovers local entries and embeds one existing controller without exposing other sessions or project configuration', async () => {
  const f = await fixture();
  const privateKey = 'native-model-secret-for-test';
  await f.app.setHostUserSettings({ agent: { permissionPolicy: 'read-only', models: [{ id: 'native-model', name: 'Native model', source: 'third-party',
    apiKind: 'openai-completions', model: 'native-test', apiKey: privateKey, baseUrl: 'http://127.0.0.1:1/v1' }] } });
  const board = await f.state('board');
  const bridge = async (operation: string, input: object) => f.call('board', { type: 'kanban-bridge', nonce: board.kanban.preview.nonce,
    call: { requestId: randomUUID(), operation, input } });
  const listed = await bridge('entries.list', {});
  expect(listed.value.map((entry: any) => entry.entryId)).toEqual(f.entries.map(entry => entry.entryId));
  const agent = await f.state('agent');
  const viewId = 'view-isolated', key = 'bot-private-workbench';
  const opened = await bridge('conversations.openView', { viewId, entryId: 'agent', conversationId:key, draft: `Native draft ${privateKey}` });
  expect(opened.ok).toBe(true);
  const conversationId = opened.value.messages[0].value.conversationId;
  expect(conversationId).toMatch(/^[a-f0-9-]{36}$/);
  expect(opened.value.html).toBeUndefined();
  expect(opened.value.messages[0]).toMatchObject({ type: 'bot-state', value: { conversationId, entryId: 'agent' } });
  const mounted = await bridge('conversations.viewMessage', { viewId, message: { type: 'view-mount', mountId: 1, mode: 'conversation', ui: {} } });
  const url = new URL(mounted.value.find((item: any) => item.type === 'view-document').url, f.app.url);
  expect((await fetch(url)).status).toBe(404);
  const html = await (await fetch(url, { headers: { 'sec-fetch-dest': 'iframe' } })).text();
  expect(html).toContain('steamharness-conversation-view');
  expect(html).not.toContain(new URLSearchParams(new URL(f.app.url).hash.slice(1)).get('session'));
  expect((await fetch(url, { headers: { 'sec-fetch-dest': 'iframe' } })).status).toBe(404);
  // Refreshing the host's model list must not close a mounted Bot or replace its draft.
  await f.app.setHostUserSettings({agent:{permissionPolicy:'workspace',models:[]}});
  // A profile check advances the check epoch without changing the identity.
  await f.call('agent', { type: 'verify' });
  const ready = await bridge('conversations.viewMessage', { viewId, message: { type: 'ready' } });
  expect(ready.ok,JSON.stringify(ready.error)).toBe(true);
  const snapshot = ready.value.find((message: any) => message.type === 'state');
  expect(snapshot.activeId).toBe(conversationId);
  expect(snapshot.sessions).toHaveLength(1);
  expect(snapshot.sessions[0].draft.text).toContain('Native draft');
  expect(JSON.stringify(snapshot)).not.toContain(privateKey);
  expect(snapshot.configurations).toBeUndefined();
  for (const message of [{ type: 'send', sessionId: agent.activeId, text: 'Forged', params: {} }, { type: 'project-configuration', call: { action: 'save' } }, { type: 'project-reload' },
    { type: 'resume', values: { approved: true } }, { type: 'tool-policy', policies: {} }])
    expect((await bridge('conversations.viewMessage', { viewId, message })).ok).toBe(false);
  await bridge('conversations.closeView', { viewId });
  expect((await bridge('conversations.viewMessage', { viewId, message: { type: 'ready' } })).error.code).toBe('KANBAN_BRIDGE_SESSION_INVALID');
  await bridge('conversations.openView', { viewId, entryId: 'agent', conversationId });
  const resolved = await bridge('conversations.viewMessage', { viewId, message: { type: 'resolve', params: {} } });
  expect(resolved.ok).toBe(true);
  expect(resolved.value.find((message: any) => message.type === 'params')?.error).toBeUndefined();
  const otherId = 'another-native-view';
  await bridge('conversations.openView', { viewId: otherId, entryId: 'agent', conversationId });
  expect((await bridge('conversations.viewMessage', { viewId: otherId, message: { type: 'resolve', params: {} } })).ok).toBe(true);
  await bridge('conversations.closeView', { viewId: otherId });
  await bridge('conversations.closeView', { viewId });
  const native = await f.state('agent');
  expect(native.sessions.find((session: any) => session.id === conversationId).draft.text).toBe(snapshot.sessions[0].draft.text);
  expect(native.sessions.some((session: any) => session.id === agent.activeId)).toBe(true);
});

it('returns all authorized Workflow receipts to an embedded composer without waiting for models', async () => {
  const f = await fixture({submission:true}), board = await f.state('board');
  const receipts = [{ id: 'durable-1', conversationId: 'researcher-session', status: 'queued', botId: 'researcher' },
    { id: 'durable-2', conversationId: 'executor-session', status: 'queued', botId: 'executor' }];
  vi.mocked(f.runtime.run).mockResolvedValueOnce({ status: 'success', result: { ok: true,
    data: { errCode:0,errMessage:'',output: { data: { errCode: 0, errMessage: '', data: receipts } } } } } as Report);
  const bridge = (operation: string, input: object) => f.call('board', { type: 'kanban-bridge', nonce: board.kanban.preview.nonce,
    call: { requestId: randomUUID(), operation, input } });
  const viewId = 'multi-bot-composer';
  expect((await bridge('conversations.openView', { viewId, entryId: 'agent', conversationId: 'composer-session', ui: { presentation: 'composer' },
    submit: { entryId: 'workflow', entrypointId: 'operation', payload: { threadId: 'topic' } } })).ok).toBe(true);
  const sent = await bridge('conversations.viewMessage', { viewId, message: { type: 'send', text: '@bot:all review', params: {}, requestId: 'stable-submission' } });
  expect(sent.ok, JSON.stringify(sent)).toBe(true);
  expect(sent.value.find((message: any) => message.type === 'sent')).toMatchObject({ requestId: 'stable-submission', receiptId: 'durable-1', external: true, submissionResult: receipts });
  const request = vi.mocked(f.runtime.run).mock.calls.at(-1)![0];
  expect(request.entryCall).toMatchObject({ entryId: 'board',conversationId:'composer-session' });
  expect(request.args[0]).toBe('--submission');
  expect(request.args).toContain(JSON.stringify({ threadId: 'topic', conversationId: 'composer-session', text: '@bot:all review', params: {}, requestId: 'stable-submission' }));
  await bridge('conversations.closeView', { viewId });
});

it('shows a Workflow business rejection and links embedded send failures to Kanban diagnostics', async () => {
  const f = await fixture({submission:true}), board = await f.state('board');
  const bridge = (operation: string, input: object) => f.call('board', { type: 'kanban-bridge', nonce: board.kanban.preview.nonce,
    call: { requestId: randomUUID(), operation, input } });
  const viewId = 'rejected-composer';
  expect((await bridge('conversations.openView', { viewId, entryId: 'agent', conversationId: 'composer-session',
    submit: { entryId: 'workflow', entrypointId: 'operation', payload: { threadId: 'topic' } } })).ok).toBe(true);
  vi.mocked(f.runtime.run).mockResolvedValueOnce({ status: 'success', result: { data: { errCode:0,errMessage:'',output: { data: {
    errCode: 409, errMessage: '请先恢复对话，再继续运行。',
  } } } } } as Report);
  const rejected = await bridge('conversations.viewMessage', { viewId, message: { type: 'send', text: 'Continue', params: {}, requestId: 'rejected' } });
  expect(rejected).toMatchObject({ ok: false, error: { code: 'KANBAN_SUBMISSION_REJECTED', detail: '请先恢复对话，再继续运行。', diagnosticId: expect.any(String) } });
  const diagnostics = await f.call('board', { type: 'kanban-diagnostics' });
  expect(diagnostics.value.requests).toContainEqual(expect.objectContaining({
    operation: 'conversations.viewMessage', diagnosticId: rejected.error.diagnosticId, ok: false,
    error: expect.objectContaining({ code: 'KANBAN_SUBMISSION_REJECTED' }),
  }));
  vi.mocked(f.runtime.run).mockResolvedValueOnce({ status: 'success', result: { data: { errCode:0,errMessage:'',output: { data: { errCode: 0, errMessage: '', data: [] } } } } } as Report);
  const invalid = await bridge('conversations.viewMessage', { viewId, message: { type: 'send', text: 'Continue', params: {}, requestId: 'invalid' } });
  expect(invalid).toMatchObject({ ok: false, error: { code: 'KANBAN_SUBMISSION_INVALID_RECEIPT' } });
  await bridge('conversations.closeView', { viewId });
});

it('shares Bot history and controls with a headless client, without selecting another native tab or admitting stale commands', async () => {
  const f = await fixture({ localHistory: [{ id: 'private-im', title: 'Private IM', origin: 'host', messages: [], createdAt: 1, updatedAt: 1 }] });
  const board = await f.state('board'), original = (await f.state('agent')).activeId;
  const clientId = randomUUID(), viewId = 'test-control', conversationId = randomUUID();
  const bridge = (operation: string, input: object, page = clientId) => f.call('board', { type: 'kanban-bridge', clientId: page, nonce: board.kanban.preview.nonce,
    call: { requestId: randomUUID(), operation, input } });
  const run = (message: object) => bridge('conversations.viewMessage', { viewId, message });
  const state = async (message: object) => {
    const result = await run(message);
    expect(result.ok, JSON.stringify(result.error)).toBe(true);
    return result.value.find((m: any) => m.type === 'bot-state').value;
  };
  const open = await bridge('conversations.openView', { viewId, entryId: 'agent', conversationId });
  expect(open.value.messages).toMatchObject([{ type: 'bot-state', value: { conversationId, readOnly: false } }]);
  expect(await state({ type: 'draft', text: 'Draft A' })).toMatchObject({ draft: 'Draft A' });
  expect(await state({ type: 'session-action', id: conversationId, action: 'rename', title: 'First' })).toMatchObject({ title: 'First' });
  expect(await state({ type: 'session-action', id: conversationId, action: 'pin', pinned: true })).toMatchObject({ pinned: true });
  const other = randomUUID();
  expect(await state({ type: 'view-select', sessionId: conversationId, id: other, create: true })).toMatchObject({ conversationId: other, draft: '' });
  expect((await run({ type: 'draft', sessionId: conversationId, text: 'Stale' })).ok).toBe(false);
  expect((await run({ type: 'view-select', sessionId: other, id: 'private-im' })).ok).toBe(false);
  const list = (await bridge('conversations.list', { entryId: 'agent' })).value;
  expect(list).toContainEqual(expect.objectContaining({ conversationId, title: 'First', pinned: true }));
  expect(JSON.stringify(list)).not.toContain('private-im');
  const mounted = await run({ type: 'view-mount', mountId: 1, mode: 'workspace', ui: {} });
  expect(JSON.stringify(mounted.value)).not.toContain('private-im');
  expect(mounted.value.find((m: any) => m.type === 'state').sessions.length).toBeGreaterThan(1);
  expect((await run({ type: 'view-mode', mountId: 1, mode: 'conversation' })).value.find((m: any) => m.type === 'state').sessions).toHaveLength(1);
  expect(await state({ type: 'view-select', sessionId: other, id: conversationId })).toMatchObject({ draft: 'Draft A' });
  expect((await f.state('agent')).activeId).toBe(original);
  const secondPage = randomUUID();
  const duplicate = await bridge('conversations.openView', { viewId: 'second', entryId: 'agent', conversationId }, secondPage);
  expect(duplicate.value.messages[0].value.readOnly).toBe(true);
  const second = (message: object) => bridge('conversations.viewMessage', { viewId: 'second', message }, secondPage);
  expect((await second({ type: 'session-action', id: conversationId, action: 'delete' })).ok).toBe(false);
  expect((await second({ type: 'view-state' })).value[0].value.conversationId).toBe(conversationId);
  expect((await run({ type: 'resolve', sessionId: other, params: {}, requestId: 41 })).value[0]).toMatchObject({ type: 'params', stale: true, requestId: 41 });
  expect((await run({ type: 'session-action', id: conversationId, action: 'delete' })).ok).toBe(true);
  expect((await bridge('conversations.list', { entryId: 'agent' })).value.some((row: any) => row.conversationId === conversationId)).toBe(false);
});

it('controls the native queue by stable item ID, stops and retries without a mounted document', async () => {
  const f = await fixture({ inputQueue: true }), board = await f.state('board');
  const viewId = 'headless', conversationId = randomUUID();
  const bridge = (operation: string, input: object) => f.call('board', { type: 'kanban-bridge', nonce: board.kanban.preview.nonce,
    call: { requestId: randomUUID(), operation, input } });
  await bridge('conversations.openView', { viewId, entryId: 'agent', conversationId });
  const call = async (type: string, fields: object = {}) => {
    const reply = await bridge('conversations.viewMessage', { viewId, message: { type, sessionId: conversationId, ...fields } });
    expect(reply.ok, JSON.stringify(reply.error)).toBe(true);
    return reply.value.find((m: any) => m.type === 'bot-state').value;
  };
  const first = randomUUID(), queued = randomUUID(), last = randomUUID(), edited = randomUUID();
  const send = (requestId: string, text: string) => call('send', { requestId, text, params: {} });
  expect((await send(first, 'start')).running).toBe(true);
  await send(queued, 'second'); await send(last, 'third');
  expect((await call('queue-reorder', { ids: [last, queued] })).queue[0].id).toBe(last);
  expect(await call('queue-edit', { id: queued })).toMatchObject({ draft: 'second', editingQueueId: queued });
  const result = await call('send', { requestId: edited, text: 'edited', params: {}, editingQueueId: queued });
  expect(result.queue[1]).toMatchObject({ id: queued, requestId: edited, text: 'edited' });
  expect((await call('queue-edit', { id: queued })).draft).toBe('edited');
  await call('queue-cancel-edit');
  await call('queue-remove', { id: last });
  expect((await call('queue-remove', { id: queued })).queue).toHaveLength(0);
  await call('stop');
  await vi.waitFor(async () => expect((await call('view-state')).running).toBe(false));
  expect((await call('retry', { messageId: first })).running).toBe(true);
  await call('stop');
});

it('lets same-page views share a session writer and retains it until the final view closes', async () => {
  const f = await fixture(), board = await f.state('board');
  const bridge = (operation: string, input: object) => f.call('board', { type: 'kanban-bridge', nonce: board.kanban.preview.nonce,
    call: { requestId: randomUUID(), operation, input } });
  const open = (viewId: string) => bridge('conversations.openView', { viewId, entryId: 'agent', conversationId: 'same-topic' });
  const state = async (viewId: string) => {
    const result = await bridge('conversations.viewMessage', { viewId, message: { type: 'ready' } });
    expect(result.ok).toBe(true); return result.value.find((message: any) => message.type === 'state');
  };
  expect((await open('group-composer')).ok).toBe(true);
  expect((await open('focused-bot')).ok).toBe(true);
  expect(await state('group-composer')).toMatchObject({ conversationAccess: { readOnly: false } });
  expect(await state('focused-bot')).toMatchObject({ conversationAccess: { readOnly: false } });
  await bridge('conversations.closeView', { viewId: 'group-composer' });
  expect(await state('focused-bot')).toMatchObject({ conversationAccess: { readOnly: false } });
  await bridge('conversations.closeView', { viewId: 'focused-bot' });
  expect((await open('restored-bot')).ok).toBe(true);
  expect(await state('restored-bot')).toMatchObject({ conversationAccess: { readOnly: false } });
});

it('releases embedded writers when a board closes before its event stream opens', async () => {
  const f = await fixture(), board = await f.state('board'), page = randomUUID(), native = randomUUID();
  const id = (await f.state('agent')).activeId;
  const open = () => f.post('board', { type: 'kanban-bridge', clientId: page, nonce: board.kanban.preview.nonce,
    call: { requestId: randomUUID(), operation: 'conversations.openView', input: { viewId: 'composer', entryId: 'agent', conversationId: id } } });
  expect((await (await open()).json()).messages[0].ok).toBe(true);
  const ready = () => f.call('agent', { type: 'ready', clientId: native });
  expect((await ready()).conversationAccess.readOnly).toBe(true);
  const response = await fetch(`${f.app.origin}/entries/board/api/conversation-page`, { method: 'POST',
    headers: { Authorization: `Bearer ${new URL(f.app.url).hash.slice('#session='.length)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'leave', clientId: page }) });
  expect(response.status).toBe(204);
  expect((await ready()).conversationAccess.readOnly).toBe(false);
  expect((await open()).status).toBe(409);
});

it('checks the writer before dispatching an embedded Workflow submission', async () => {
  const f = await fixture(), board = await f.state('board');
  const session = (await f.call('agent', { type: 'ready', clientId: randomUUID() })).activeId;
  const bridge = (operation: string, input: object) => f.call('board', { type: 'kanban-bridge', nonce: board.kanban.preview.nonce,
    call: { requestId: randomUUID(), operation, input } });
  const viewId = 'read-only-composer';
  expect((await bridge('conversations.openView', { viewId, entryId: 'agent', conversationId: session,
    submit: { entryId: 'workflow', entrypointId: 'operation', payload: {} } })).ok).toBe(true);
  vi.mocked(f.runtime.run).mockResolvedValueOnce({ status: 'success' } as Report);
  const result = await bridge('conversations.viewMessage', { viewId, message: { type: 'send', text: 'A queued click', params: {}, requestId: 'click' } });
  expect(result).toMatchObject({ ok: false, error: { code: 'CONVERSATION_OWNED_ELSEWHERE' } });
  expect(f.runtime.run).not.toHaveBeenCalled();
});

it('keeps embedded draft navigation scoped and drops its late reply after close', async () => {
  const f = await fixture(), board = await f.state('board'), original = (await f.state('agent')).activeId;
  const page = randomUUID(), id = randomUUID(), viewId = 'composer';
  const bridge = (operation: string, input: object) => f.call('board', { type: 'kanban-bridge', clientId: page, nonce: board.kanban.preview.nonce,
    call: { requestId: randomUUID(), operation, input } });
  const navigate = (requestId: number, text: string, attachments: object[] = []) => bridge('conversations.viewMessage', { viewId,
    message: { type: 'navigate', id, requestId, updates: [{ id, draft: { text, attachments } }] } });
  expect((await bridge('conversations.openView', { viewId, conversationId: id, entryId: 'agent' })).ok).toBe(true);
  expect((await navigate(1, 'saved')).ok).toBe(true);
  expect((await f.state('agent')).activeId).toBe(original);
  let enter!: () => void, resume!: () => void;
  const started = new Promise<void>(resolve => { enter = resolve; }), gate = new Promise<void>(resolve => { resume = resolve; });
  vi.mocked(f.runtime.readFile).mockImplementationOnce(async (_project, fileId) => {
    enter(); await gate;
    return { reference: { id: fileId, name: 'note', kind: 'file', size: 1, storage: 'local', mimeType: 'text/plain', createdAt: new Date().toISOString(), conversationId: id }, path: 'note' };
  });
  const pending = navigate(2, 'stale', [{ id: 'note' }]);
  try { await started; expect((await bridge('conversations.closeView', { viewId })).ok).toBe(true); }
  finally { resume(); }
  expect((await pending).ok).toBe(false);
  const clientId = randomUUID();
  await f.call('agent', { type: 'navigate', clientId, requestId: 1, id, updates: [] });
  const native = await f.call('agent', { type: 'ready', clientId });
  expect(native.sessions.find((session: ConversationSession) => session.id === id)?.draft.text).toBe('saved');
  expect(native.conversationAccess.readOnly).toBe(false);
});

it('expires an embedded view when its conversation is removed without claiming the default conversation', async () => {
  const f = await fixture(), board = await f.state('board'), original = (await f.state('agent')).activeId;
  const viewId = 'removed-view', id = randomUUID(), clientId = randomUUID();
  const bridge = (operation: string, input: object) => f.call('board', { type: 'kanban-bridge', nonce: board.kanban.preview.nonce,
    call: { requestId: randomUUID(), operation, input } });
  expect((await bridge('conversations.openView', { viewId, entryId: 'agent', conversationId: id })).ok).toBe(true);
  await f.call('agent', { type: 'navigate', id, clientId, requestId: 1, updates: [] });
  const { conversationAccess } = await f.call('agent', { type: 'ready', clientId });
  await f.call('agent', { type: 'conversation-takeover', clientId, sessionId: id, writerVersion: conversationAccess.writerVersion });
  expect((await f.post('agent', { type: 'session-action', action: 'delete', id, sessionId: id, clientId })).ok).toBe(true);
  const expired = await bridge('conversations.viewMessage', { viewId, message: { type: 'ready' } });
  expect(expired).toMatchObject({ ok: false, error: { code: 'KANBAN_BRIDGE_SESSION_INVALID' } });
  expect((await bridge('conversations.openView', { viewId, entryId: 'agent', conversationId: original })).ok).toBe(true);
});

it.each([
  { id: undefined, platform: undefined }, { id: 'local-draft', platform: false }, { id: randomUUID(), platform: true },
])('runs every local entry and restores history without contacting the platform (platform UI: $platform)', async ({ id, platform }) => {
  const nativeFetch = globalThis.fetch, remote: string[] = [];
  const server = 'https://record-platform.test';
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (new URL(String(input)).hostname === '127.0.0.1') return nativeFetch(input, init);
    remote.push(String(input)); return Response.json({ errCode: 500 }, { status: 500 });
  });
  const f = await fixture({ id, platform, savedServer: server });
  const bot = await f.state('agent'), workflow = await f.state('workflow'), board = await f.state('board');
  for (const state of [bot, workflow, board]) {
    expect(state.serverData).toBeUndefined();
    expect(state.project.id).toBe(bot.project.id);
  }
  await f.call('agent', { type: 'send', text: 'Run offline', params: {}, attachments: [] });
  await f.call('workflow', { type: 'workflow-run', entrypointId: 'operation', params: {} });
  await vi.waitFor(() => expect(f.active.has('agent') && f.active.has('workflow')).toBe(true));
  const preview = await fetch(new URL(board.kanban.preview.url, f.app.origin), { headers: { Authorization: `Bearer ${new URLSearchParams(new URL(f.app.url).hash.slice(1)).get('session')}` } });
  expect(preview.status).toBe(200);
  expect(JSON.parse(await readFile(path.join(f.directory, 'steamharness.json'), 'utf8')).id).toBe(id);
  for (const operation of f.active.values()) operation.finish({ status: 'success', output: { items: [] } });
  await vi.waitFor(async () => {
    expect((await f.state('workflow')).running).toBe(false);
    expect((await f.state('agent')).running).toBe(false);
  });
  await f.reopen();
  expect((await f.state('agent')).sessions[0].messages.map((message: { content: string }) => message.content)).toContain('Run offline');
  expect((await f.state('workflow')).runs.length).toBeGreaterThan(0);
  expect(remote).toEqual([]);
});


it('manages effective settings from the selected Studio Web conversation only with its gateway proof', async () => {
  const previewKey = 'a'.repeat(64), id = randomUUID();
  const f = await fixture({ botSettings: true, credentials: { host: vi.fn(), previewKey } });
  const headers = { 'x-steamharness-preview-mount': `/p/${'b'.repeat(43)}`, 'x-steamharness-preview-credential': previewKey };
  const { activeId, botSettings } = await f.call('agent', { type: 'ready', clientId: id });
  expect(botSettings).toBe('ready');
  const message = { type: 'bot-settings', sessionId: activeId, clientId: id, collection: 'variables', input: { action: 'set', name: 'deploy.region', scope: 'conversation', definition: { value: 'west' } } };
  expect((await f.post('agent', message)).status).toBe(400);
  expect((await f.post('agent', message, { ...headers, 'x-steamharness-preview-credential': '0'.repeat(64) })).status).toBe(400);
  expect((await f.post('agent', message, headers)).status).toBe(200);
  const read = { ...message, input: { action: 'get', name: 'deploy.region' } };
  const result = await (await f.post('agent', read, headers)).json();
  expect(result.messages[0].result.entry).toMatchObject({ scope: 'conversation', definition: { value: 'west' } });
  const otherId = randomUUID();
  await f.call('agent', { type: 'navigate', id: otherId, clientId: id, requestId: 1, updates: [{ id: otherId, create: true, draft: { text: '', attachments: [] } }] });
  expect((await f.post('agent', read, headers)).status).toBe(400);
  const other = await (await f.post('agent', { ...read, sessionId: otherId }, headers)).json();
  expect(other.messages[0].result.entry).toBeNull();
});


it.each([true, false])('resolves a shared child from the host selection (child storage supported: %s)', async supported => {
  const id = randomUUID(), owner = randomUUID(), child = randomUUID(), previewKey = 'c'.repeat(64);
  const f = await fixture({ botSettings: true, botSettingsChildren: supported, credentials: { host: vi.fn(), previewKey }, localHistory: [
    { id: owner, title: 'Root', messages: [], queuedInputs: [] },
    { id: child, title: 'Child', agentOwnerId: owner, agentConversationId: 42, messages: [], queuedInputs: [] },
  ] });
  const headers = { 'x-steamharness-preview-mount': `/p/${'b'.repeat(43)}`, 'x-steamharness-preview-credential': previewKey };
  const select = (session: string, requestId: number) => f.call('agent', { type: 'navigate', id: session, clientId: id, requestId, updates: [] });
  const call = (sessionId: string, input: object) => f.post('agent', { type: 'bot-settings', sessionId, clientId: id, collection: 'variables', input }, headers);
  const write = (value: string) => ({ action: 'set', scope: 'conversation', name: 'region', definition: { value } });
  const read = { action: 'get', name: 'region' };
  await select(owner, 1); expect((await call(owner, write('parent'))).status).toBe(200);
  await select(child, 2); const current = await call(child, read);
  if (!supported) { expect(current.status).toBe(400); return; }
  expect(await current.json()).toMatchObject({ messages: [{ result: { entry: null } }] });
  expect((await call(child, write('child'))).status).toBe(200);
  expect(await (await call(child, read)).json()).toMatchObject({ messages: [{ result: { entry: { definition: { value: 'child' } } } }] });
  await select(owner, 3);
  expect(await (await call(owner, read)).json()).toMatchObject({ messages: [{ result: { entry: { definition: { value: 'parent' } } } }] });
});

it('clamps agent.permissionPolicy to host-fixed mode in embedded Kanban conversation views while keeping default mode in direct views', async () => {
  const f = await fixture({ permissionDefault: true });
  await f.app.setHostUserSettings({ agent: { permissionPolicy: 'workspace' } });
  const direct = await f.state('agent');
  expect(direct.project.fields.find((field: any) => field.name === 'permissionPolicy')?.userSetting).toEqual({
    key: 'agent.permissionPolicy', mode: 'default',
  });

  const board = await f.state('board');
  const bridge = (operation: string, input: object) => f.call('board', {
    type: 'kanban-bridge', nonce: board.kanban.preview.nonce,
    call: { requestId: randomUUID(), operation, input },
  });
  const viewId = 'view-fixed-permission';
  expect((await bridge('conversations.openView', { viewId, entryId: 'agent', conversationId: randomUUID() })).ok).toBe(true);
  await bridge('conversations.viewMessage', { viewId, message: { type: 'view-mount', mountId: 1, mode: 'conversation', ui: {} } });
  const ready = await bridge('conversations.viewMessage', { viewId, message: { type: 'ready' } });
  const snapshot = ready.value.find((message: any) => message.type === 'state');
  expect(snapshot.project.fields.find((field: any) => field.name === 'permissionPolicy')?.userSetting).toEqual({
    key: 'agent.permissionPolicy', mode: 'fixed',
  });
  await bridge('conversations.closeView', { viewId });
});
