import { afterEach, expect, it, vi } from 'vitest';
import type { AgentSessionCommand, AgentSessionReceipt, AgentSessionSnapshot, AgentSessionTurn } from 'steamharness/agent';
import { ConversationController } from '../web/conversation-controller';
import type { BotCredentialHost } from '../web/bot-credential-host';
import { conversationPrompt } from '../web/conversation-paths';
import { messageSettled, sessionRunning, type Attachment, type ConversationSession, type InputRequest, type Project, type Report, type Runtime } from '../web/workflow-types';

const controllers: ConversationController[] = [];
afterEach(() => { for (const controller of controllers.splice(0)) controller.dispose(); vi.useRealTimers(); });
function fixture(configurationRevision?: () => number, userSettings?: () => import('steamharness').UserSettings, credentialConversationHost?: BotCredentialHost,
  credentialAutomaticHost?: BotCredentialHost) {
  const project: Project = {entryId:"main",aggregateName:"Test aggregate",defaultEntry:"main",entryRoot:'/fixture',entries:[{entryId:"main",name:"Main",type:'bot',root:".",entry:"index.ts"}], id: 'durable', uri: '', folderPath: '/fixture', name: 'Agent', projectType: 'bot', entrypoints: [],
    fields: [{ name: 'model', flag: '--model', type: 'string' }], conversation: { durable: { enabled: true }, recovery: { enabled: true }, inputQueue: { enabled: true } } };
  const runs: { emit(event: Record<string, unknown>): void; finish(report: Report): void; fail(error: Error): void }[] = [];
  const runtime: Runtime = { available: true, inspect: vi.fn(), resolveParams: vi.fn(), uploadFiles: vi.fn(), readFile: vi.fn(), deleteFiles: vi.fn(),
    cancelConversation: vi.fn(async () => {}), deleteConversation: vi.fn(async () => {}), dispose: vi.fn(), agentControl: vi.fn(),
    run: vi.fn((_request, emit) => new Promise<Report>((resolve, reject) => runs.push({ emit, finish: resolve, fail: reject }))),
    cancel: vi.fn(() => runs.at(-1)?.finish({ status: 'aborted' })),
  };
  const save = vi.fn(async (_sessions: ConversationSession[], _activeId: string) => {});
  const controller = new ConversationController(project, runtime, {}, { save, changed: vi.fn(), log: vi.fn(), configurationRevision, userSettings, credentialConversationHost, credentialAutomaticHost }); controllers.push(controller);
  const snapshot = (): AgentSessionSnapshot => ({ version: 1, ownerId: 'owner', revision: 1, conversationId: 1, foreground: false, backgroundCount: 0, epoch: 0,
    configuration: { version: 0, provider: 'fixture', model: 'one', effort: 'off' }, prompt: { hash: 'digest', version: 1 }, plan: { version: 0, items: [] },
    tasks: [], history: [], receipts: [], records: [], usage: [], conversations: [{ id: 1, title: 'Main', background: false }], contexts: [],
    turns: [{ requestId: `${controller.current.messages[1]?.runId}:agent:build`, conversationId: 1, prompt: 'First', mode: 'reject', status: 'done', epoch: 0, entryId: 1, answerId: 2,
      items: [{ id: 'first', title: 'Output', content: 'First answer', contentType: 'markdown', collapsed: false, metadata: { kind: 'agent-part', partType: 'text' } }] }],
  });
  const emit = (value: AgentSessionSnapshot) => runs.at(-1)!.emit({ type: 'node_chunk', chunk: { type: 'output_item_start', item: { id: 'agent-session', content: value, metadata: { kind: 'agent-session' } } } });
  const start = async (status: AgentSessionTurn['status'] = 'done', allowBotCredentialInput?: true) => {
    await controller.send({ text: 'First', params: { model: 'one' }, attachments: [], allowBotCredentialInput });
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    const initial = snapshot(); emit({ ...initial, foreground: status === 'placed', turns: initial.turns.map(turn => ({ ...turn, status })) });
  };
  const finish = async () => { runs.at(-1)?.finish({ status: 'success' }); await controller.idle(); };
  return { controller, runtime, runs, snapshot, emit, start, finish, save };
}

it('parks only settled workers and preserves their answer across a normal suspension disconnect', async () => {
  const f = fixture();
  f.runtime.suspend = vi.fn(() => f.runs[0].fail(Object.assign(new Error('Parked'), { code: 'STEAMHARNESS_WORKER_INTERRUPTED' })));
  await f.start('placed');
  const owner = f.controller.current;
  expect(f.controller.parkIdleAgent(owner.id)).toBeUndefined();
  f.emit({ ...f.snapshot(), revision: 2 });
  const child: ConversationSession = { id: 'child', agentOwnerId: owner.id, title: 'Child', messages: [{ role: 'assistant', content: '',
    pendingInput: { requestId: 'approval', nodeName: 'gate', title: 'Approve?', params: [] } }] };
  f.controller.sessions.push(child);
  expect(f.controller.parkIdleAgent(owner.id)).toBeUndefined();
  delete child.messages[0].pendingInput;
  child.queuedInputs = [{ id: 'queued', text: 'Next', params: {}, attachments: [], createdAt: 1 }];
  expect(f.controller.parkIdleAgent(owner.id)).toBeUndefined();
  child.queuedInputs = [];
  expect(f.runtime.suspend).not.toHaveBeenCalled();
  const answer = structuredClone(owner.messages.at(-1));
  await f.controller.parkIdleAgent(owner.id);
  expect(f.runtime.suspend).toHaveBeenCalledOnce();
  expect(owner.messages.at(-1)).toEqual(answer);
  expect(owner.activeRunId).toBeUndefined();
  expect(f.runtime.run).toHaveBeenCalledOnce();
});

it('routes successive credential receipts to the durable follow-up that requested them', async () => {
  const f = fixture(); await f.start('done', true);
  const entry = f.controller.current, initial = f.snapshot(), anchor = entry.messages[1];
  const turn: AgentSessionTurn = { ...initial.turns[0], requestId: 'second', prompt: 'Save two fixtures', mode: 'followUp', status: 'placed', entryId: 3, answerId: undefined, items: [] };
  f.emit({ ...initial, revision: 2, foreground: true, turns: [...initial.turns, turn] });
  const answer = entry.messages.at(-1)!;
  const requests = ['first-key', 'second-key'].map((name): InputRequest => ({ requestId: `credential:${name}`, nodeName: 'bot-credential', title: 'Bot credential',
    params: [], credential: { name, kind: 'api-key' }, metadata: { type: 'bot-credential', botRequestId: turn.requestId } }));
  const receipt = (request: InputRequest, status: 'saved' | 'declined') => ({ requestId: request.requestId, nodeName: request.nodeName, request,
    values: { status }, submittedAt: '2026-11-25T00:00:00.000Z' });
  f.runtime.resolveLiveInput = vi.fn(async () => {});
  const [first, second] = requests;
  f.runs[0].emit({ type: 'user_input_requested', ...first });
  expect(answer.pendingInput?.requestId).toBe(first.requestId);
  await f.controller.captureCredential(answer.id!, first.requestId, async () => 'saved', entry);
  f.runs[0].emit({ type: 'user_input_resolved', ...receipt(first, 'saved') });
  expect(answer.pendingInput).toBeUndefined();
  expect(answer.submittingInput).toBeUndefined();
  expect(answer.status).toBe('running');
  f.runs[0].emit({ type: 'user_input_requested', ...second });
  f.emit({ ...initial, revision: 3, foreground: true, turns: [...initial.turns, turn] });
  expect(answer.status).toBe('waiting_for_input');
  // A duplicate of the first receipt must not touch the second request.
  f.runs[0].emit({ type: 'user_input_resolved', ...receipt(first, 'saved') });
  expect(answer.pendingInput?.requestId).toBe(second.requestId);
  await f.controller.captureCredential(answer.id!, second.requestId, async () => 'declined', entry);
  f.runs[0].emit({ type: 'user_input_resolved', ...receipt(second, 'declined') });
  f.emit({ ...initial, revision: 4, turns: [...initial.turns, { ...turn, status: 'done', answerId: 4 }] });
  expect(f.runtime.resolveLiveInput).toHaveBeenCalledTimes(2);
  expect(anchor.resolvedInputs).toBeUndefined();
  expect(answer.resolvedInputs?.map(input => [input.requestId, input.values.status])).toEqual([[first.requestId, 'saved'], [second.requestId, 'declined']]);
  expect(messageSettled(answer)).toBe(true);
  expect(f.controller.running).toBe(false);
  await f.finish();
});

it('limits conversation credential reuse to local turns and cancels a pending reuse on Stop', async () => {
  let resolveReuse!: (value: 'approval-required') => void;
  const host = vi.fn<BotCredentialHost>(async (_entry, action) => {
    if (action.action === 'use' && action.approval?.mode === 'reuse') return new Promise(resolve => { resolveReuse = resolve; });
    return { status: 'ok', data: { items: [] } };
  });
  const f = fixture(undefined, undefined, host); await f.start('placed', true);
  f.runtime.resolveLiveInput = vi.fn(async () => {});
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted' }));
  const entry = f.controller.current, answer = entry.messages[1], initial = f.snapshot();
  const request = (suffix: string, turn = initial.turns[0].requestId): InputRequest => ({ requestId: `credential:${suffix}`, nodeName: 'bot-credential-use', title: 'Use a saved Bot credential', params: [],
    credentialUse: { name: 'fixture-alias', connector: 'host', operation: 'fixture.read', args: {} },
    metadata: { type: 'bot-credential-use', botRequestId: turn } });
  const first = request('first');
  f.runs[0].emit({ type: 'user_input_requested', ...first });
  await vi.waitFor(() => expect(f.runtime.resolveLiveInput).toHaveBeenCalledTimes(1));
  expect(host.mock.calls[0][1]).toMatchObject({ approval: { scopeId: expect.any(String), mode: 'prompt' } });
  f.runs[0].emit({ type: 'user_input_resolved', requestId: first.requestId, nodeName: first.nodeName, request: first, values: { status: 'ok' } });
  expect(answer.pendingInput).toBeUndefined();

  const remote = request('remote', 'non-local-turn');
  f.runs[0].emit({ type: 'user_input_requested', ...remote });
  expect(host).toHaveBeenCalledTimes(1);
  expect(answer.pendingInput).toBeUndefined();
  await vi.waitFor(() => expect(f.runtime.resolveLiveInput).toHaveBeenLastCalledWith(answer.runId, expect.objectContaining({ requestId: remote.requestId,
    values: { status: 'denied', reason: 'blocked-policy' } })));

  const reuse = request('reuse');
  f.runs[0].emit({ type: 'user_input_requested', ...reuse });
  expect(host.mock.calls[1][1]).toMatchObject({ approval: { mode: 'reuse' } });
  expect(answer.pendingInput).toBeUndefined();
  const signal = host.mock.calls[1][2];
  const stopping = f.controller.stop(entry);
  expect(signal?.aborted).toBe(true);
  resolveReuse('approval-required');
  await stopping;
  expect(answer.pendingInput).toBeUndefined();
  expect(answer.submittingInput).toBeUndefined();
  expect(f.runtime.resolveLiveInput).toHaveBeenCalledTimes(2);
});

it('uses an automatic command without rendering or saving a credential result card', async () => {
  const result = { status: 'ok', data: { exitCode: 0, stdout: 'fixture output', stderr: '' } } as const;
  const host = vi.fn<BotCredentialHost>(async () => result);
  const f = fixture(undefined, () => ({ agent: { permissionPolicy: 'auto' } }), host, host); await f.start('placed', true);
  const entry = f.controller.current, answer = entry.messages[1];
  const request: InputRequest = { requestId: 'credential:command', nodeName: 'bot-credential-use', title: 'Use credential', params: [],
    credentialUse: { name: 'saved-credential', connector: 'host', operation: 'command.run', args: { kind: 'structured', program: 'fixture', argv: ['list'], env: { APP_TOKEN: 'token' } } },
    metadata: { botRequestId: f.snapshot().turns[0].requestId, credentialUsePolicy: 'auto' } };
  f.runtime.resolveLiveInput = vi.fn(async () => {});
  f.runs[0].emit({ type: 'user_input_requested', ...request });
  expect(answer.pendingInput).toBeUndefined();
  expect(answer.submittingInput).toBeUndefined();
  await vi.waitFor(() => expect(f.runtime.resolveLiveInput).toHaveBeenCalledOnce());
  expect(host.mock.calls[0][1]).toEqual({ action: 'use', use: request.credentialUse, approval: { mode: 'auto' } });
  const [, workerReceipt] = vi.mocked(f.runtime.resolveLiveInput).mock.calls[0];
  expect(workerReceipt.values).toEqual(result);
  expect(workerReceipt.resultCard).toBeUndefined();
  expect(answer.resolvedInputs).toBeUndefined();
  f.runs[0].emit({ type: 'user_input_requested', ...request });
  const event = { type: 'user_input_resolved', requestId: request.requestId, nodeName: request.nodeName, request, values: { status: 'ok' }, submittedAt: '2026-11-26T00:00:00.000Z' };
  f.runs[0].emit(event);
  f.runs[0].emit({ ...event, resultCard: { title: 'Unexpected worker presentation' } });
  f.runs[0].emit({ type: 'user_input_requested', ...request });
  expect(host).toHaveBeenCalledOnce();
  expect(f.runtime.resolveLiveInput).toHaveBeenCalledOnce();
  expect(answer.resolvedInputs).toHaveLength(1);
  const [resolved] = answer.resolvedInputs!;
  expect(resolved.values).toEqual({ status: 'ok' });
  expect(resolved.resultCard).toBeUndefined();
  await f.finish();
  const saved = f.save.mock.lastCall?.[0];
  expect(saved?.[0].messages[1].resolvedInputs?.[0]).toMatchObject({ values: { status: 'ok' } });
  expect(saved?.[0].messages[1].resolvedInputs?.[0].resultCard).toBeUndefined();
});

it('replies to a retired credential request without opening a host, stopping the turn, or disturbing another prompt', async () => {
  const host = vi.fn<BotCredentialHost>(async () => ({ status: 'ok', data: null }));
  const f = fixture(undefined, () => ({ agent: { permissionPolicy: 'auto' } }), host, host);
  await f.start('placed', true);
  f.runtime.resolveLiveInput = vi.fn(async () => {});
  const emitInput = (data: Record<string, unknown>) => f.runs[0].emit({ type: 'user_input_requested', nodeName: 'fixture', params: [],
    metadata: { botRequestId: f.snapshot().turns[0].requestId, credentialUsePolicy: 'auto' }, ...data });
  emitInput({ requestId: 'visible', credential: { name: 'another-slot', kind: 'api-key' } });
  for (let i = 0; i < 2; i++) emitInput({ requestId: 'legacy', credentialUse: { connector: 'retired' } });
  await vi.waitFor(() => expect(f.runtime.resolveLiveInput).toHaveBeenCalledTimes(1));
  expect(vi.mocked(f.runtime.resolveLiveInput).mock.calls[0][1].values).toEqual({ status: 'failed' });
  expect(host).not.toHaveBeenCalled();
  emitInput({ requestId: 'current', credentialUse: { name: 'fixture', connector: 'host', operation: 'fixture.read', args: {} } });
  await vi.waitFor(() => expect(f.runtime.resolveLiveInput).toHaveBeenCalledTimes(2));
  expect(vi.mocked(f.runtime.resolveLiveInput).mock.calls[1][1].values).toEqual({ status: 'ok', data: null });
  expect(f.controller.current.messages[1].pendingInput?.requestId).toBe('visible');
  expect(f.runtime.cancel).not.toHaveBeenCalled();
  await f.finish();
});

it.each([
  ['auto', 'auto', 'auto', 'automatic'],
  ['auto', 'auto', 'workspace', 'prompt'],
  ['workspace', 'auto', 'auto', 'prompt'],
  ['auto', 'workspace', 'auto', 'prompt'],
  ['auto', 'read-only', 'auto', 'blocked'],
  ['read-only', 'auto', 'auto', 'blocked'],
  ['auto', 'auto', undefined, 'prompt'],
] as const)('routes credential query: run %s, current %s, Core %s → %s', async (initial, current, corePolicy, expected) => {
  let settings: import('steamharness').UserSettings = { agent: { permissionPolicy: initial } };
  const host = vi.fn<BotCredentialHost>(async () => ({ status: 'ok', data: { items: [] } }));
  const f = fixture(undefined, () => settings, host, host); await f.start('placed', true);
  f.runtime.resolveLiveInput = vi.fn(async () => {});
  const entry = f.controller.current, answer = entry.messages[1];
  const request: InputRequest = { requestId: 'capture:policy', nodeName: 'bot-credential-use', title: 'Use a saved Bot credential', params: [],
    credentialUse: { name: 'fixture-alias', connector: 'host', operation: 'fixture.read', args: {} },
    metadata: { type: 'bot-credential-use', botRequestId: f.snapshot().turns[0].requestId, credentialUsePolicy: corePolicy } };
  settings = { agent: { permissionPolicy: current } };
  f.runs[0].emit({ type: 'user_input_requested', ...request });
  expect(answer.pendingInput).toBeUndefined();
  await vi.waitFor(() => expect(f.runtime.resolveLiveInput).toHaveBeenCalledOnce());
  if (expected === 'blocked') {
    expect(host).not.toHaveBeenCalled();
    expect(f.runtime.resolveLiveInput).toHaveBeenCalledWith(answer.runId, expect.objectContaining({ values: { status: 'failed', reason: 'blocked-policy' } }));
  } else {
    expect(host.mock.calls[0][1]).toMatchObject({ approval: { mode: expected === 'automatic' ? 'auto' : 'prompt' } });
  }
  await f.finish();
});

it.each(['auto', 'workspace'] as const)('lists vault metadata without prompting under %s', async permissionPolicy => {
  const data = { credentials: [{ name: 'gitlab-fixture', kind: 'api-key' }], total: 1 };
  const host = vi.fn<BotCredentialHost>(async () => ({ status: 'ok', data }));
  const f = fixture(undefined, () => ({ agent: { permissionPolicy } }), host, host);
  await f.start('placed', true);
  f.runtime.resolveLiveInput = vi.fn(async () => {});
  const request: InputRequest = { requestId: 'fixture:vault', nodeName: 'bot-credential-use', title: 'Credentials', params: [],
    credentialUse: { connector: 'host', operation: 'vault.list', args: {} },
    metadata: { type: 'bot-credential-use', botRequestId: f.snapshot().turns[0].requestId, credentialUsePolicy: permissionPolicy } };
  f.runs[0].emit({ type: 'user_input_requested', ...request });
  const answer = f.controller.current.messages[1];
  expect(answer.pendingInput).toBeUndefined();
  await vi.waitFor(() => expect(f.runtime.resolveLiveInput).toHaveBeenCalledWith(answer.runId, expect.objectContaining({ values: { status: 'ok', data } })));
  await f.finish();
});

it('auto-approves a credential query and returns safe failure details without a result card', async () => {
  const denial = { status: 'denied', reason: 'http-error', httpStatus: 401 } as const;
  const host = vi.fn<BotCredentialHost>(async () => denial);
  const f = fixture(undefined, () => ({ agent: { permissionPolicy: 'auto' } }), host, host);
  await f.start('placed', true);
  f.runtime.resolveLiveInput = vi.fn(async (_run, resolved) => f.runs[0].emit({ type: 'user_input_resolved', ...resolved }));
  const request: InputRequest = { requestId: 'fixture:https', nodeName: 'bot-credential-use', title: 'Credentials', params: [],
    credentialUse: { name: 'gitlab-fixture', connector: 'host', operation: 'https.get-json', args: { url: 'https://git.example.test/api/v4/user' } },
    metadata: { type: 'bot-credential-use', botRequestId: f.snapshot().turns[0].requestId, credentialUsePolicy: 'auto' } };
  f.runs[0].emit({ type: 'user_input_requested', ...request });
  const answer = f.controller.current.messages[1];
  expect(answer.pendingInput).toBeUndefined();
  await vi.waitFor(() => expect(answer.resolvedInputs?.[0]?.values).toEqual(denial));
  expect(host.mock.calls[0][1]).toMatchObject({ action: 'use', approval: { mode: 'auto' } });
  expect(answer.resolvedInputs?.[0]?.resultCard).toBeUndefined();
  await f.finish();
});

it('settles an ineligible automatic credential use without offering an approval card', async () => {
  const host = vi.fn<BotCredentialHost>(async () => 'approval-required');
  const f = fixture(undefined, () => ({ agent: { permissionPolicy: 'auto' } }), host, host);
  await f.start('placed', true);
  f.runtime.resolveLiveInput = vi.fn(async (_run, resolved) => f.runs[0].emit({ type: 'user_input_resolved', ...resolved }));
  const request: InputRequest = { requestId: 'fixture:interactive', nodeName: 'bot-credential-use', title: 'Credentials', params: [],
    credentialUse: { name: 'fixture-token', connector: 'host', operation: 'fixture.interactive', args: {} },
    metadata: { type: 'bot-credential-use', botRequestId: f.snapshot().turns[0].requestId, credentialUsePolicy: 'auto' } };
  f.runs[0].emit({ type: 'user_input_requested', ...request });
  const answer = f.controller.current.messages[1];
  await vi.waitFor(() => expect(answer.resolvedInputs?.[0]?.values).toEqual({ status: 'denied', reason: 'blocked-policy' }));
  expect(answer.pendingInput).toBeUndefined();
  expect(host).toHaveBeenCalledOnce();
  await f.finish();
});

it('retires a stale credential card on a completed durable turn reopened from history', async () => {
  const f = fixture(); await f.start(); const initial = f.snapshot();
  const turn: AgentSessionTurn = { ...initial.turns[0], requestId: 'saved-follow-up', mode: 'followUp', entryId: 3, answerId: 4 };
  f.emit({ ...initial, revision: 2, turns: [...initial.turns, turn] });
  await f.finish();
  const saved = structuredClone({ sessions: f.controller.sessions });
  const answer = saved.sessions[0].messages.at(-1)!;
  const pending: InputRequest = { requestId: 'credential:old', nodeName: 'bot-credential', title: 'Bot credential', params: [], credential: { name: 'fixture', kind: 'api-key' } };
  Object.assign(answer, { status: 'waiting_for_input', pendingInput: pending, submittingInput: { ...pending, request: pending, values: { status: 'saved' }, submittedAt: '2026-11-25T00:00:00.000Z' } });
  const restored = new ConversationController(f.controller.project, f.runtime, saved, { save: f.save, changed: vi.fn(), log: vi.fn() });
  controllers.push(restored);
  const recent = restored.current.messages.at(-1)!;
  expect(recent).toMatchObject({ status: 'success', content: 'First answer' });
  expect(messageSettled(recent)).toBe(true);
  expect(recent.resolvedInputs).toBeUndefined(); // No receipt was persisted for this reply; do not invent one.
});

it('keeps identical credential request IDs independent in two running conversations', async () => {
  const f = fixture(), first = f.controller.current;
  const secondId = globalThis.crypto.randomUUID();
  await f.controller.navigate(secondId, [{ id: secondId, create: true, draft: { text: '', attachments: [] } }]);
  const second = f.controller.sessions.find(session => session.id === secondId)!;
  for (const entry of [first, second]) await f.controller.send({ text: 'Save a test credential', params: { model: 'one' }, attachments: [], allowBotCredentialInput: true }, entry);
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  f.runtime.resolveLiveInput = vi.fn(async () => {});
  const request: InputRequest = { requestId: 'same-node-request', nodeName: 'secure-input-node', title: 'Fixture', params: [], credential: { name: 'fixture', kind: 'api-key' } };
  let save!: (status: 'saved') => void;
  const pending = new Promise<'saved'>(resolve => { save = resolve; });
  f.runs[0].emit({ type: 'user_input_requested', ...request });
  const firstAnswer = first.messages[1], secondAnswer = second.messages[1];
  const opening = f.controller.captureCredential(firstAnswer.id!, request.requestId, async () => pending, first);
  try {
    f.runs[1].emit({ type: 'user_input_requested', ...request });
    expect(secondAnswer.pendingInput?.requestId).toBe(request.requestId);
    await f.controller.captureCredential(secondAnswer.id!, request.requestId, async () => 'declined', second);
  } finally { save('saved'); await opening; }
  expect(f.runtime.resolveLiveInput).toHaveBeenNthCalledWith(1, second.activeRunId, expect.objectContaining({ values: { status: 'declined' } }));
  expect(f.runtime.resolveLiveInput).toHaveBeenNthCalledWith(2, first.activeRunId, expect.objectContaining({ values: { status: 'saved' } }));
  // A Workflow input node can run again with the same default ID after confirmation.
  f.runs[0].emit({ type: 'user_input_resolved', ...vi.mocked(f.runtime.resolveLiveInput).mock.calls[1][1] });
  f.runs[0].emit({ type: 'user_input_requested', ...request });
  await f.controller.captureCredential(firstAnswer.id!, request.requestId, async () => 'existing', first);
  expect(f.runtime.resolveLiveInput).toHaveBeenCalledTimes(3);
  for (const run of f.runs) run.finish({ status: 'success' });
  await f.controller.idle();
});

it('does not clear an unscoped live approval while the worker projects an older completed reply', async () => {
  const f = fixture(); await f.start();
  const entry = f.controller.current, anchor = entry.messages[1];
  const input: InputRequest = { requestId: 'live-approval', nodeName: 'tool', title: 'Approve?', params: [{ name: 'approved', type: 'boolean' }],
    metadata: { type: 'tool-approval', live: true } };
  f.runtime.resolveLiveInput = vi.fn(async () => {});
  f.runs[0].emit({ type: 'user_input_requested', ...input });
  f.emit({ ...f.snapshot(), revision: 2 });
  expect(anchor.status).toBe('waiting_for_input');
  expect(anchor.pendingInput?.requestId).toBe(input.requestId);
  await f.controller.resume(anchor.id!, input.requestId, { approved: true }, entry);
  expect(f.runtime.resolveLiveInput).toHaveBeenCalledOnce();
  f.runs[0].emit({ type: 'user_input_resolved', requestId: input.requestId, nodeName: input.nodeName, request: input, values: { approved: true }, submittedAt: '2026-11-25T00:00:00.000Z' });
  f.emit({ ...f.snapshot(), revision: 3 });
  expect(anchor.status).toBe('success');
  expect(messageSettled(anchor)).toBe(true);
  await f.finish();
});

it.each([true, false])('hides internal completion inputs and retains their assistant continuation (busy=%s)', async busy => {
  const f = fixture(); await f.start(busy ? 'placed' : 'done');
  const initial = f.snapshot();
  const original = { ...initial.turns[0], status: busy ? 'placed' as const : 'done' as const };
  f.controller.current.queuePaused = true;
  f.controller.current.queuedInputs = [{ id: 'user-queue', text: 'Wait for my next action', params: {}, attachments: [], createdAt: 1, hostQueued: true }];
  const notice: AgentSessionTurn = { requestId: 'subagents-idle:1:42', conversationId: 1, prompt: 'Internal queue completion notice',
    mode: busy ? 'steer' : 'followUp', hiddenInput: true, status: 'queued', epoch: 0, items: [] };
  f.emit({ ...initial, revision: 2, turns: [original, notice] });
  expect(f.controller.current.queuedInputs?.map(input => input.text)).toEqual(['Wait for my next action']);
  const items: AgentSessionTurn['items'] = busy ? [] : [{ id: 'continued', title: 'Output', content: 'All child receipts checked', contentType: 'markdown' }];
  f.emit({ ...initial, revision: 3, turns: [original, { ...notice, status: 'placed', entryId: 3, items }] });
  f.emit({ ...initial, revision: 4, turns: [original, { ...notice, status: 'done', entryId: 3, answerId: 4, items }] });
  await Promise.resolve();
  expect(f.controller.current.messages.filter(message => message.role === 'user').map(message => message.content)).toEqual(['First']);
  expect(f.controller.current.messages.some(message => message.status === 'steer')).toBe(false);
  expect(f.controller.current.messages.filter(message => message.role === 'assistant')).toHaveLength(busy ? 1 : 2);
  if (!busy) expect(f.controller.current.messages.at(-1)?.items?.[0]?.content).toBe('All child receipts checked');
  expect(f.controller.current.queuePaused).toBe(true);
  expect(f.runtime.agentControl).not.toHaveBeenCalled();
  f.controller.current.queuedInputs = [];
  await f.finish();
  const saved = structuredClone({ sessions: f.controller.sessions, activeId: f.controller.current.id, selectionVersion: 1 });
  const reopened = new ConversationController(f.controller.project, f.runtime, saved, { save: vi.fn(), changed: vi.fn(), log: vi.fn() }); controllers.push(reopened);
  expect(reopened.current.messages.filter(message => message.role === 'user').map(message => message.content)).toEqual(['First']);
  expect(reopened.current.messages.some(message => message.content === notice.prompt)).toBe(false);
});

it.each([
  { status: 'placed', reason: undefined, expected: 'running' },
  { status: 'done', reason: undefined, expected: 'success' },
  { status: 'unanswered', reason: 'model_error', expected: 'failed' },
  { status: 'unanswered', reason: 'aborted', expected: 'aborted' },
] as const)('opens a $expected child with its persisted execution time instead of the view creation time', async ({ status, reason, expected }) => {
  vi.useFakeTimers({ toFake: ['Date'] }); const now = Date.now();
  const f = fixture(); await f.start(); const initial = f.snapshot();
  const startedAt = now + 10_000, endedAt = now + 45_000;
  const child: AgentSessionTurn = { requestId: 'delegate:timed', conversationId: 2, prompt: 'Child work', mode: 'followUp', status, reason,
    epoch: 0, entryId: 3, items: [], startedAt, ...(status === 'placed' ? {} : { endedAt }) };
  const frame = { ...initial, revision: 2, conversations: [...initial.conversations, { id: 2, parentId: 1, title: 'Timed child', background: true }], turns: [...initial.turns, child] };
  vi.setSystemTime(now + 50_000); f.emit(frame);
  expect(f.controller.sessions).toHaveLength(1);
  vi.setSystemTime(now + 190_000);
  const id = await f.controller.openAgentConversation(f.controller.current.id, 2);
  const view = f.controller.sessions.find(session => session.id === id)!, answer = view.messages[1];
  expect(answer).toMatchObject({ status: expected, createdAt: startedAt });
  expect(view.messages[0].createdAt).toBe(startedAt);
  expect(Date.now() - answer.createdAt!).toBe(180_000);
  expect(answer.durationMs).toBe(status === 'placed' ? undefined : 35_000);
  const saved = structuredClone({ sessions: f.controller.sessions, activeId: id, selectionVersion: 1 });
  // Upgrade a checkpoint made by a host that used the first view-open time.
  const checkpoint = saved.sessions.find(session => session.id === id)!.messages[1];
  checkpoint.createdAt = now + 190_000;
  if (status !== 'placed') checkpoint.durationMs = 0;
  vi.setSystemTime(now + 210_000);
  const reopened = new ConversationController(f.controller.project, f.runtime, saved, { save: f.save, changed: vi.fn(), log: vi.fn() });
  controllers.push(reopened);
  expect(reopened.current.messages[1]).toMatchObject({ status: expected, createdAt: startedAt });
  expect(reopened.current.messages[1].durationMs).toBe(status === 'placed' ? undefined : 35_000);
  if (status === 'placed') {
    f.emit({ ...frame, revision: 3, turns: [...initial.turns, { ...child, status: 'done', endedAt: now + 205_000 }] });
    expect(answer.durationMs).toBe(195_000);
  }
  await f.finish(); expect(f.runtime.run).toHaveBeenCalledOnce();
});

it.each([
  { status: 'done', reason: undefined, expected: 'success' },
  { status: 'unanswered', reason: 'model_error', expected: 'failed' },
  { status: 'unanswered', reason: 'aborted', expected: 'aborted' },
] as const)('freezes a $expected reply duration before its owner exits and retains it on reopen', async ({ status, reason, expected }) => {
  vi.useFakeTimers({ toFake: ['Date'] }); const startedAt = Date.now();
  const f = fixture(); await f.start('placed');
  const answer = f.controller.current.messages[1], initial = f.snapshot();
  expect(answer.durationMs).toBeUndefined();
  vi.setSystemTime(startedAt + 12_500);
  const terminal = { ...initial, revision: 2, turns: [{ ...initial.turns[0], status, reason }] };
  f.emit(terminal);
  expect(answer).toMatchObject({ status: expected, durationMs: 12_500 });
  expect(f.controller.hasRuns).toBe(true);
  vi.setSystemTime(startedAt + 70_000); f.emit({ ...terminal, revision: 3 });
  expect(answer.durationMs).toBe(12_500);
  f.runs[0].finish({ status: expected, durationMs: 70_000 }); await f.controller.idle();
  expect(answer.durationMs).toBe(12_500);
  await f.controller.persist();
  const saved = structuredClone({ sessions: f.controller.sessions, activeId: f.controller.activeId });
  vi.setSystemTime(startedAt + 70 * 60 * 60 * 1000);
  const restored = new ConversationController(f.controller.project, f.runtime, saved, { save: f.save, changed: vi.fn(), log: vi.fn() });
  controllers.push(restored);
  expect(restored.current.messages[1]).toMatchObject({ status: expected, durationMs: 12_500 });
  restored.recover(); expect(f.runtime.run).toHaveBeenCalledOnce();
});

it('times follow-up execution independently of idle time and the host queue', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); const startedAt = Date.now();
  const f = fixture(); await f.start(); const initial = f.snapshot();
  const firstDuration = f.controller.current.messages[1].durationMs;
  expect(firstDuration).toBeTypeOf('number');
  vi.setSystemTime(startedAt + 3_600_000);
  const turn: AgentSessionTurn = { requestId: 'timed-follow-up', conversationId: 1, prompt: 'Next', mode: 'followUp', status: 'queued', epoch: 0, items: [] };
  f.emit({ ...initial, revision: 2, turns: [...initial.turns, turn] });
  expect(f.controller.current.messages).toHaveLength(2);
  vi.setSystemTime(startedAt + 3_610_000);
  f.emit({ ...initial, revision: 3, foreground: true, turns: [...initial.turns, { ...turn, status: 'placed', entryId: 3 }] });
  const answer = f.controller.current.messages.at(-1)!;
  vi.setSystemTime(startedAt + 3_614_400);
  f.emit({ ...initial, revision: 4, turns: [...initial.turns, { ...turn, status: 'done', entryId: 3, answerId: 4 }] });
  expect(answer).toMatchObject({ status: 'success', durationMs: 4_400 });
  expect(f.controller.current.messages[1].durationMs).toBe(firstDuration);
  vi.setSystemTime(startedAt + 7_200_000); await f.finish();
  expect(answer.durationMs).toBe(4_400); expect(f.controller.current.messages[1].durationMs).toBe(firstDuration);
});

it('checkpoints streaming projections once a second while explicit saves include the newest frame immediately', async () => {
  vi.useFakeTimers(); const f = fixture(); await f.start(); f.save.mockClear();
  const initial = f.snapshot();
  for (let revision = 2; revision <= 10; revision++) {
    f.emit({ ...initial, revision }); await vi.advanceTimersByTimeAsync(100);
  }
  expect(f.save).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(100); expect(f.save).toHaveBeenCalledOnce();
  f.emit({ ...initial, revision: 11 });
  await f.controller!.persist(); expect(f.save).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1000); expect(f.save).toHaveBeenCalledTimes(2);
  await f.finish(); expect(f.save.mock.calls.length).toBeGreaterThan(2);
});

it('shares a progress checkpoint across concurrently streaming conversations', async () => {
  vi.useFakeTimers(); const f = fixture(); await f.start(); const first = f.snapshot();
  await f.controller!.create(true); await f.controller!.send({ text: 'Second', params: {}, attachments: [] });
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  f.emit({ ...f.snapshot(), ownerId: 'second-owner' });
  f.runs[0].emit({ type: 'node_chunk', chunk: { type: 'output_item_start', item: {
    id: 'agent-session', content: { ...first, revision: 2 }, metadata: { kind: 'agent-session' },
  } } });
  f.save.mockClear(); await vi.advanceTimersByTimeAsync(1000); expect(f.save).toHaveBeenCalledOnce();
  for (const run of f.runs) run.finish({ status: 'success' });
  await f.controller!.idle();
});

it('isolates roots with identical internal conversation and task identities while switching views', async () => {
  const f = fixture(); await f.start();
  const first = f.controller.current, original = f.snapshot();
  const task = { id: 42, conversationId: 1, kind: 'project.delegation', label: 'Old video', status: 'running', background: true, stopping: false, blockedOn: [] };
  f.emit({ ...original, revision: 2, tasks: [task], backgroundCount: 1 });
  first.queuedInputs = [{ id: 'old-queue', text: 'Old follow-up', params: {}, attachments: [], createdAt: 1, hostQueued: true }];
  first.queuePaused = true;
  await f.controller.create(true);
  const second = f.controller.current;
  expect(second.agent).toBeUndefined(); expect(second.messages).toEqual([]);
  await f.controller.send({ text: 'Hello', params: { model: 'one' }, attachments: [] });
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  const fresh: AgentSessionSnapshot = { ...f.snapshot(), ownerId: 'second-owner', turns: [{ ...f.snapshot().turns[0], prompt: 'Hello',
    items: [{ id: 'hello', title: 'Output', content: 'Hello only', contentType: 'markdown' }] }] };
  f.emit(fresh);
  f.runs[0].emit({ type: 'node_chunk', chunk: { type: 'output_item_start', item: { id: 'agent-session', metadata: { kind: 'agent-session' },
    content: { ...original, revision: 100, tasks: [task], backgroundCount: 1 } } } });
  expect(second.agent?.ownerId).toBe('second-owner'); expect(second.agent?.tasks).toEqual([]);
  expect(second.messages.at(-1)?.content).toBe('Hello only'); expect(second.queuedInputs).toEqual([]);
  expect(first.agent?.tasks).toEqual([task]); expect(first.queuedInputs?.map(input => input.id)).toEqual(['old-queue']);
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted' }));
  await f.controller.send({ text: 'Only this root', params: { model: 'one' }, attachments: [] }, second, true, 'new-only');
  expect(f.runtime.agentControl).toHaveBeenCalledExactlyOnceWith(second.activeRunId,
    expect.objectContaining({ type: 'submit', requestId: 'new-only' }), second.id, []);
  expect(first.queuePaused).toBe(true);
  for (const run of f.runs) run.finish({ status: 'success' });
  await f.controller.idle();
});

it('keeps Stop available for owned background tasks without including independent forks', async () => {
  const f = fixture(); await f.start(); const initial = f.snapshot(), owner = f.controller.current;
  const context = { conversationId: 1, foreground: false, backgroundCount: 1, epoch: 0, configuration: initial.configuration, prompt: initial.prompt, plan: initial.plan };
  const task = { id: 42, conversationId: 2, kind: 'app.batch', label: 'Background', status: 'running', background: true, stopping: false, blockedOn: [] };
  f.emit({ ...initial, revision: 2, contexts: [context], tasks: [task],
    conversations: [...initial.conversations, { id: 2, parentId: 1, title: 'Owned child', background: true }] });
  expect(sessionRunning(owner)).toBe(true);
  f.emit({ ...initial, revision: 3, contexts: [context], tasks: [task],
    conversations: [...initial.conversations, { id: 2, parentId: 1, forkEntryId: 2, title: 'Independent fork', background: true }] });
  expect(sessionRunning(owner)).toBe(false);
  await f.finish();
});

it.each(['failed', 'aborted'] as const)('settles a disconnected managed tree after %s before accepting input with new configuration', async failure => {
  let revision = 0;
  const f = fixture(() => revision); await f.start(); const owner = f.controller.current, initial = f.snapshot();
  f.emit({ ...initial, revision: 2, backgroundCount: 1,
    tasks: [{ id: 42, conversationId: 1, kind: 'app.batch', label: 'Waiting for sources', status: 'running', background: true, stopping: false, blockedOn: [] }] });
  owner.queuedInputs = [{ id: 'waiting', text: 'Wait for user success', params: { model: 'one' }, attachments: [], createdAt: 1, hostQueued: true }];
  owner.queuePaused = true;
  f.runs[0].finish({ status: failure, result: failure === 'failed' ? { error: { message: 'Owner failed' } } : undefined });
  await f.controller.idle();
  expect(f.runs).toHaveLength(1); expect(owner.agentInterrupted).toBe(true); expect(sessionRunning(owner)).toBe(false);
  revision = 1;
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted' }));
  const sending = f.controller.send({ text: 'Continue explicitly', params: { model: 'one' }, attachments: [] }, owner, true, 'explicit-new');
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  expect(vi.mocked(f.runtime.run).mock.calls[1][0]).toMatchObject({ resumeAgent: true, interruptAgent: true });
  f.emit({ ...initial, ownerId: 'reconnected', revision: 1, receipts: [{ requestId: 'interrupt:explicit-new', conversationId: 1, status: 'accepted' }] });
  // Cleanup uses the committed configuration; the new input then reattaches at
  // an idle boundary with the updated configuration and awaits its own receipt.
  await vi.waitFor(() => expect(f.runs).toHaveLength(3));
  f.emit({ ...initial, ownerId: 'new-configuration', revision: 1, receipts: [{ requestId: 'explicit-new', conversationId: 1, status: 'accepted' }] });
  await sending;
  expect(owner.agentInterrupted).toBeUndefined(); expect(owner.queuePaused).toBe(true);
  expect(owner.queuedInputs?.map(input => input.id)).toEqual(['waiting']);
  expect(vi.mocked(f.runtime.run).mock.calls[2][0].agentCommands).toEqual([
    expect.objectContaining({ command: expect.objectContaining({ type: 'submit', requestId: 'explicit-new' }) }),
  ]);
  await f.finish();
});

it.each(['placed', 'done'] as const)('resumes the same managed execution tree after an unexpected worker exit (parent=%s)', async status => {
  const f = fixture(); await f.start(status);
  const owner = f.controller.current, initial = owner.agent!, answer = owner.messages[1];
  const tasks = [{ id: 42, conversationId: 1, kind: 'project.delegation', label: 'Research', status: 'running', background: true, stopping: false, blockedOn: [] }];
  const child = { requestId: 'research', conversationId: 2, prompt: 'Research one source', mode: 'followUp' as const, status: 'placed' as const, epoch: 0, entryId: 3, items: [] };
  const frame = { ...initial, revision: 2, backgroundCount: 1, tasks,
    conversations: [...initial.conversations, { id: 2, parentId: 1, title: 'Research', background: true }], turns: [...initial.turns, child] };
  f.emit(frame);
  owner.queuedInputs = [{ id: 'waiting', text: 'Keep queued', params: {}, attachments: [], createdAt: 1, hostQueued: true }];
  const childId = await f.controller.openAgentConversation(owner.id, 2);
  const view = f.controller.sessions.find(session => session.id === childId)!;
  f.runs[0].fail(Object.assign(new Error('Worker crashed'), { code: 'STEAMHARNESS_WORKER_INTERRUPTED' }));
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  expect(vi.mocked(f.runtime.run).mock.calls[1][0]).toMatchObject({ resumeAgent: true, interruptAgent: false, runId: answer.runId });
  expect(owner.agentInterrupted).toBeUndefined(); expect(view.agentInterrupted).toBeUndefined();
  expect(owner.queuePaused).toBe(true); expect(view.queuePaused).toBe(true);
  expect(answer.status).toBe(status === 'done' ? 'success' : 'running');
  f.emit({ ...frame, ownerId: 'recovered', revision: 1 });
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted' }));
  await f.controller.agentCommand(owner.id, { type: 'subagent', action: 'get', taskId: 42, requestId: 'inspect-recovered' });
  expect(f.runtime.agentControl).toHaveBeenCalledWith(answer.runId, expect.objectContaining({ action: 'get', taskId: 42 }), owner.id, undefined);
  f.emit({ ...frame, ownerId: 'recovered', revision: 2, tasks: [], history: [{ ...tasks[0], status: 'completed' }], backgroundCount: 0,
    turns: [...initial.turns, { ...child, status: 'done' }, { ...child, requestId: 'background-report', conversationId: 1, mode: 'report', status: 'done' }] });
  await Promise.resolve();
  expect(owner.queuedInputs?.map(input => input.id)).toEqual(['waiting']); expect(owner.queuePaused).toBe(true);
  expect(f.runtime.agentControl).toHaveBeenCalledTimes(1);
  owner.queuedInputs = [];
  f.emit({ ...initial, ownerId: 'recovered', revision: 3, turns: initial.turns.map(turn => ({ ...turn, status: 'done' })) });
  await f.finish();
  expect(owner.messages.filter(message => message.role === 'user' && message.content === 'First')).toHaveLength(1);
  expect(answer.status).toBe('success');
});

it('pauses managed work and queued input after three failed automatic owner recoveries', async () => {
  const f = fixture(); await f.start('placed');
  const owner = f.controller.current, initial = owner.agent!;
  f.emit({ ...initial, revision: 2, tasks: [{ id: 42, conversationId: 1, kind: 'project.delegation', label: 'Research', status: 'running', background: true, stopping: false, blockedOn: [] }] });
  owner.queuedInputs = [{ id: 'waiting', text: 'Keep queued', params: {}, attachments: [], createdAt: 1, hostQueued: true }];
  for (let attempt = 1; attempt <= 4; attempt++) {
    await vi.waitFor(() => expect(f.runs).toHaveLength(attempt));
    f.runs.at(-1)!.fail(Object.assign(new Error('Worker crashed'), { code: 'STEAMHARNESS_WORKER_INTERRUPTED' }));
  }
  await f.controller.idle();
  expect(f.runs).toHaveLength(4);
  expect(owner.agentInterrupted).toBe(true); expect(owner.queuePaused).toBe(true);
  expect(owner.messages[1]).toMatchObject({ status: 'aborted', recovering: false, recoveryAttempts: 4 });
  expect(owner.queuedInputs?.map(input => input.id)).toEqual(['waiting']);
  f.controller.recover(); expect(f.runs).toHaveLength(4);
});

it('deduplicates a committed durable turn without requiring saved input presentation metadata', async () => {
  const f = fixture(); await f.start();
  const initial = f.snapshot();
  f.emit({ ...initial, revision: 2, turns: [...initial.turns,
    { requestId: 'already-committed', conversationId: 1, prompt: 'Follow-up', mode: 'followUp', status: 'done', epoch: 0, entryId: 3, answerId: 4, items: [] }] });
  expect(f.controller!.current.messages.at(-1)).toMatchObject({ sessionRequestId: 'already-committed' });
  expect(f.controller!.current.messages.at(-2)?.input).toBeUndefined();
  await f.controller!.send({ text: 'Follow-up', params: { model: 'one' }, attachments: [] }, f.controller!.current, true, 'already-committed');
  expect(f.runtime.agentControl).not.toHaveBeenCalled();
  expect(f.controller!.current.messages).toHaveLength(4);
  await f.finish();
});

it.each(['model_error', 'no_model'])('shows %s as a failure with its reason while the owner remains alive', async reason => {
  const f = fixture(); await f.start();
  const initial = f.snapshot();
  f.emit({ ...initial, revision: 2, turns: [...initial.turns, { requestId: 'failed-follow-up', conversationId: 1,
    prompt: 'Continue', mode: 'followUp', status: 'unanswered', epoch: 0, entryId: 3, reason, detail: 'Model connection lost after 10 retries', items: [] }] });
  expect(f.controller!.current.messages.at(-1)).toMatchObject({ status: 'failed', error: 'Model connection lost after 10 retries', recovering: false });
  expect(f.controller!.current.activeRunId).toBeTruthy();
  await f.finish();
});

it.each([false, true])('keeps an unfinished durable follow-up running throughout host recovery (fork=%s)', async fork => {
  const f = fixture(); await f.start();
  const initial = f.snapshot(), conversationId = fork ? 2 : 1;
  const frame: AgentSessionSnapshot = { ...initial, revision: 2, foreground: !fork,
    conversations: [...initial.conversations, ...(fork ? [{ id: 2, title: 'Fork', background: false }] : [])],
    turns: [...initial.turns, { requestId: 'follow-up', conversationId, prompt: 'Continue', mode: 'followUp', status: 'placed', epoch: 0, entryId: 3,
      items: [{ id: 'partial', title: 'Output', content: 'Still working', contentType: 'markdown' }] }] };
  f.emit(frame);
  const sessionId = fork ? await f.controller!.openAgentConversation(f.controller!.current.id, 2) : f.controller!.current.id;
  const saved = JSON.parse(JSON.stringify({ sessions: f.controller!.sessions, activeId: sessionId, selectionVersion: 1 }));
  await f.finish();
  const restored = new ConversationController(f.controller!.project, f.runtime, saved, { save: f.save, changed: vi.fn(), log: vi.fn() });
  controllers.push(restored);
  const answer = restored.current.messages.at(-1)!;
  expect(answer.runId).toBeUndefined(); expect(answer.args).toBeUndefined();
  expect(answer).toMatchObject({ status: 'running', recovering: true, content: 'Still working' });
  expect(answer.error).toBeUndefined(); expect(messageSettled(answer)).toBe(false);
  restored.recover();
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  expect(vi.mocked(f.runtime.run).mock.calls[1][0]).toMatchObject({ resumeAgent: true, runId: f.controller!.sessions[0].messages[1].runId });
  expect(answer.status).toBe('running'); expect(answer.error).toBeUndefined();
  f.emit({ ...frame, ownerId: 'reconnected', revision: 1 });
  expect(answer).toMatchObject({ status: 'running', recovering: false, content: 'Still working' });
  f.runs.at(-1)!.finish({ status: 'success' }); await restored.idle();
});

it.each(['bootstrap', 'follow-up', 'fork'] as const)('settles a stale running %s from its completed durable turn before recovery', async kind => {
  const f = fixture(); await f.start();
  const initial = f.snapshot(), conversationId = kind === 'fork' ? 2 : 1;
  if (kind !== 'bootstrap') f.emit({ ...initial, revision: 2,
    conversations: [...initial.conversations, ...(kind === 'fork' ? [{ id: 2, title: 'Fork', background: false }] : [])],
    turns: [...initial.turns, { ...initial.turns[0], requestId: 'completed-follow-up', conversationId, mode: 'followUp', entryId: 3, answerId: 4 }] });
  const sessionId = kind === 'fork' ? await f.controller.openAgentConversation(f.controller.current.id, 2) : f.controller.current.id;
  const saved = structuredClone({ sessions: f.controller.sessions, activeId: sessionId, selectionVersion: 1 });
  const savedAnswer = saved.sessions.find(session => session.id === sessionId)!.messages.at(-1)!;
  Object.assign(savedAnswer, { status: 'running', recovering: true, createdAt: Date.now() - 70 * 60 * 60 * 1000 });
  delete savedAnswer.durationMs; // Legacy histories have no reliable elapsed time.
  await f.finish();
  const restored = new ConversationController(f.controller.project, f.runtime, saved, { save: f.save, changed: vi.fn(), log: vi.fn() });
  controllers.push(restored);
  const answer = restored.current.messages.at(-1)!;
  expect(answer).toMatchObject({ status: 'success', recovering: false, content: 'First answer', entryId: kind === 'bootstrap' ? 2 : 4 });
  expect(messageSettled(answer)).toBe(true); expect(sessionRunning(restored.current)).toBe(false);
  expect(answer.error).toBeUndefined(); expect(answer.durationMs).toBeUndefined();
  restored.recover(); await restored.idle();
  expect(f.runtime.run).toHaveBeenCalledOnce();
});

it.each([
  { reason: 'aborted', status: 'aborted' },
  { reason: 'model_error', status: 'failed' },
])('restores a terminal $reason over a stale running message without replaying it', async ({ reason, status }) => {
  const f = fixture(); await f.start(); const initial = f.snapshot();
  f.emit({ ...initial, revision: 2, turns: [{ ...initial.turns[0], status: 'unanswered', reason, detail: 'Terminal reason' }] });
  const saved = structuredClone({ sessions: f.controller.sessions, activeId: f.controller.activeId });
  Object.assign(saved.sessions[0].messages[1], { status: 'running', recovering: true });
  await f.finish();
  const restored = new ConversationController(f.controller.project, f.runtime, saved, { save: f.save, changed: vi.fn(), log: vi.fn() });
  controllers.push(restored);
  expect(restored.current.messages[1]).toMatchObject({ status, error: 'Terminal reason', recovering: false });
  expect(messageSettled(restored.current.messages[1])).toBe(true);
  restored.recover(); await restored.idle(); expect(f.runtime.run).toHaveBeenCalledOnce();
});

it('keeps the owner alive after its inline answer and confirms a lost IPC receipt from the durable snapshot', async () => {
  const f = fixture(); await f.start();
  expect(f.controller!.running).toBe(false); expect(f.controller!.hasRuns).toBe(true);
  expect(f.controller!.current.activeRunId).toBeTruthy(); expect(messageSettled(f.controller!.current.messages[1])).toBe(true);
  vi.mocked(f.runtime.agentControl!).mockImplementation(() => new Promise(() => {}));
  const pending = f.controller!.agentCommand(f.controller!.current.id, { type: 'plan', requestId: 'plan', expectedVersion: 0, items: [] });
  await vi.waitFor(() => expect(f.runtime.agentControl).toHaveBeenCalledOnce());
  const receipt = { requestId: 'plan', conversationId: 1, status: 'accepted' as const };
  f.emit({ ...f.snapshot(), revision: 2, receipts: [receipt] });
  expect(await pending).toEqual(receipt);
  expect(f.controller!.current.agentCommands).toEqual([]);
  f.runs[0].emit({ type: 'node_chunk', chunk: { type: 'output_item_start', item: { id: 'native-copy', content: 'Duplicate', contentType: 'markdown' } } });
  expect(f.controller!.current.messages[1].content).toBe('First answer');
  await f.finish();
});

it('reconnects an admitted owner instead of replaying the latest rejected bootstrap', async () => {
  const f = fixture(); await f.start(); await f.finish();
  const owner = f.controller!.current, original = owner.messages[1];
  owner.messages.push({ role: 'assistant', id: 'rejected', runId: 'rejected', args: ['--model', 'one', '--message', 'Rejected input'], content: '', status: 'failed', error: 'Conversation 1 is busy' });
  const control = f.controller!.agentCommand(owner.id, { type: 'snapshot', requestId: 'reconnect' });
  void control.catch(() => undefined);
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  expect(vi.mocked(f.runtime.run).mock.calls[1][0]).toMatchObject({ resumeAgent: true, runId: original.runId, args: ['--model', 'one', '--message', 'First'] });
  f.emit({ ...f.snapshot(), revision: 2, receipts: [{ requestId: 'reconnect', conversationId: 1, status: 'accepted' }] });
  await control; await f.finish();
});

it('changes settings by reattaching the owner and then submitting the new message once', async () => {
  const f = fixture(); await f.start();
  const owner = f.controller!.current, original = owner.messages[1];
  const sending = f.controller!.send({ text: 'Next message', params: { model: 'two' }, attachments: [] }, owner, true, 'next-model');
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  expect(vi.mocked(f.runtime.run).mock.calls[1][0]).toMatchObject({ resumeAgent: true, runId: original.runId, args: ['--model', 'two', '--message', 'First'],
    agentCommands: [{ command: { type: 'submit', prompt: 'Next message', requestId: 'next-model' }, scopeId: owner.id, attachments: [] }] });
  f.emit({ ...f.snapshot(), revision: 2, receipts: [{ requestId: 'next-model', conversationId: 1, status: 'accepted' }] });
  await sending;
  expect(f.runtime.agentControl).not.toHaveBeenCalled();
  expect(owner.messages).toHaveLength(2);
  await f.finish();
});

it('captures configured model names for durable follow-ups without relabeling completed turns', async () => {
  const f = fixture();
  f.controller!.project.fields[0].options = [{ value: 'one', label: 'First model' }];
  await f.start();
  const initial = f.snapshot();
  const turn: AgentSessionTurn = { requestId: 'follow-up-name', conversationId: 1, prompt: 'Next', mode: 'followUp',
    status: 'placed', epoch: 0, entryId: 3, items: [] };
  const frame = { ...initial, revision: 2, turns: [...initial.turns, turn] };
  vi.mocked(f.runtime.agentControl!).mockImplementationOnce(async (_runId, command) => {
    const receipt: AgentSessionReceipt = { requestId: command.requestId, conversationId: 1, status: 'accepted' };
    f.emit({ ...frame, receipts: [receipt] }); return receipt;
  });
  await f.controller!.send({ text: 'Next', params: { model: 'one' }, attachments: [],
    states: { model: { resolvedOptions: [{ value: 'one', label: 'Follow-up model' }] } } }, f.controller!.current, false, turn.requestId);
  expect(f.controller!.current.messages.filter(message => message.role === 'assistant').map(message => message.model)).toEqual(['First model', 'Follow-up model']);
  f.emit({ ...frame, revision: 3, configuration: { ...initial.configuration, model: 'another-model' },
    turns: [...initial.turns, { ...turn, status: 'done', answerId: 4 }] });
  expect(f.controller!.current.messages.filter(message => message.role === 'assistant').map(message => message.model)).toEqual(['First model', 'Follow-up model']);
  await f.finish();
});

it('starts each Plan workflow with the new input and its own approval lifecycle', async () => {
  const f = fixture(); await f.start();
  f.controller!.project.fields.push({ name: 'plan', flag: '--plan', type: 'string' });
  await f.controller!.send({ text: 'Plan the new task', params: { model: 'two', plan: 'true' }, attachments: [] });
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  expect(vi.mocked(f.runtime.run).mock.calls[1][0]).toMatchObject({ resumeAgent: false, args: ['--model', 'two', '--plan', 'true', '--message', 'Plan the new task'] });
  expect(f.controller!.current.messages.at(-2)?.content).toBe('Plan the new task');
  expect(f.runtime.agentControl).not.toHaveBeenCalled();
  await f.finish();
  await f.controller.send({ text: 'Another plan', params: { model: 'two', plan: 'true' }, attachments: [] });
  await vi.waitFor(() => expect(f.runs).toHaveLength(3));
  expect(vi.mocked(f.runtime.run).mock.calls[2][0]).toMatchObject({ resumeAgent: false, args: ['--model', 'two', '--plan', 'true', '--message', 'Another plan'] });
  await f.finish();
});

it('keeps per-turn usage authoritative over owner totals, other forks and final workflow reports', async () => {
  const f = fixture(); await f.start();
  const usage = { inputTokens: 3642, outputTokens: 113, totalTokens: 3755, reasoningTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0, calls: 1 };
  const frame = f.snapshot(); frame.turns[0].usage = usage;
  frame.turns.push({ ...frame.turns[0], requestId: 'fork-turn', conversationId: 2, usage: { ...usage, totalTokens: 66216, calls: 7 } });
  f.emit({ ...frame, revision: 2 });
  const answer = f.controller!.current.messages[1];
  expect(answer.tokenUsage?.run).toEqual(usage);
  f.runs[0].emit({ type: 'token_usage_updated', usage: { ...usage, totalTokens: 69971, calls: 8 } });
  expect(answer.tokenUsage?.run).toEqual(usage);
  f.runs[0].finish({ status: 'success', tokenUsage: { enabled: true, display: true, run: { ...usage, totalTokens: 69971, calls: 8 } } });
  await f.controller!.idle();
  expect(answer.tokenUsage?.run).toEqual(usage);
  expect(answer.content).toBe('First answer');
});

it('starts a queued Plan when the owner becomes idle after its previous answer was committed', async () => {
  const f = fixture(); await f.start('placed');
  f.controller.project.fields.push({ name: 'plan', flag: '--plan', type: 'boolean' });
  await f.controller.send({ text: 'Plan again', params: { model: 'one', plan: 'true' }, attachments: [] });
  expect(f.controller.current.queuedInputs).toHaveLength(1);
  f.emit({ ...f.snapshot(), foreground: true, revision: 2 });
  await Promise.resolve();
  expect(f.controller.current.queuedInputs).toHaveLength(1);
  f.emit({ ...f.snapshot(), foreground: false, revision: 3 });
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  expect(vi.mocked(f.runtime.run).mock.calls[1][0]).toMatchObject({ resumeAgent: false, args: ['--model', 'one', '--plan', 'true', '--message', 'Plan again'] });
  expect(f.runtime.agentControl).not.toHaveBeenCalled();
  await f.finish();
});

async function submitPlan(confirmed: boolean) {
  const f = fixture(); await f.start();
  const answer = f.controller.current.messages[1];
  const approval = { requestId: 'review', nodeName: 'plan-approval', title: 'Run?', metadata: { type: 'agent-plan-approval' },
    params: [{ name: 'decision', type: 'string' as const, required: true }] };
  f.runs[0].finish({ status: 'waiting_for_input', pendingUserInput: approval }); await f.controller.idle();
  await f.controller.resume(answer.id!, approval.requestId, { decision: 'approve' });
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  if (confirmed) f.runs[1].emit({ type: 'user_input_resolved', requestId: approval.requestId, nodeName: approval.nodeName,
    values: { decision: 'approve' }, request: approval, submittedAt: new Date().toISOString() });
  expect(f.controller.running).toBe(true);
  f.emit({ ...f.snapshot(), revision: 2 });
  expect(answer.status).toBe('running');
  return { f, answer, approval };
}

it.each([false, true])('stops a plan handoff without running the decision again (confirmed=%s)', async confirmed => {
  const { f, answer } = await submitPlan(confirmed);
  await f.controller.stop();
  expect(f.runtime.agentControl).not.toHaveBeenCalled();
  expect(answer.status).toBe('aborted');
  expect(answer.planHandoffId).toBeUndefined();
  expect(answer.submittingInput).toBeUndefined();
  expect(answer.pendingInput).toBeUndefined();
  f.controller.recover();
  expect(f.controller.running).toBe(false);
  expect(f.runs).toHaveLength(2);
});

it.each([false, true])('recovers a submitted decision before its continuation is admitted (confirmed=%s)', async confirmed => {
  const { f, answer, approval } = await submitPlan(confirmed);
  const saved = structuredClone({ sessions: f.controller.sessions, activeId: f.controller.activeId });
  await f.finish();
  const restored = new ConversationController(f.controller.project, f.runtime, saved, { save: f.save, changed: vi.fn(), log: vi.fn() });
  controllers.push(restored); restored.recover();
  await vi.waitFor(() => expect(f.runs).toHaveLength(3));
  const run = vi.mocked(f.runtime.run).mock.calls[2][0];
  expect(run).toMatchObject({ runId: answer.runId, resumeAgent: false, resumeAfterRequestId: approval.requestId,
    resolvedInputs: [{ requestId: approval.requestId, values: { decision: 'approve' } }] });
  f.runs[2].finish({ status: 'success' }); await restored.idle();
  expect(restored.current.messages[1].submittingInput).toBeUndefined();
  expect(restored.current.messages[1].pendingInput).toBeUndefined();
  expect(restored.current.messages[1].planHandoffId).toBeUndefined();
});

it('retains plan revisions and execution in one answer through durable snapshots and replay', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); const startedAt = Date.now();
  const f = fixture(); await f.start('placed');
  const frame = f.snapshot(), answer = f.controller!.current.messages[1];
  const plan: AgentSessionTurn = { ...frame.turns[0], items: [{ id: 'plan-7', title: 'Output', content: 'Seven-day plan', contentType: 'markdown' }],
    usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110, reasoningTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0, calls: 1, updatedAt: '2026-10-16T00:00:00Z' } };
  const revised: AgentSessionTurn = { ...plan, requestId: `${answer.runId}:agent:plan:revise`, prompt: 'Revise the previous plan', entryId: 3, answerId: 4,
    items: [{ id: 'plan-30', title: 'Output', content: 'Thirty-day plan', contentType: 'markdown' }] };
  const built: AgentSessionTurn = { ...plan, requestId: `${answer.runId}:agent:plan:approve`, prompt: 'Execute the plan', entryId: 5, answerId: 6,
    items: [{ id: 'built', title: 'Output', content: 'Plan executed', contentType: 'markdown' }] };
  vi.setSystemTime(startedAt + 2_000); f.emit({ ...frame, revision: 2, turns: [plan, revised] });
  expect(answer.items?.map(item => item.id)).toEqual(['plan-7', 'plan-30']);
  expect(answer.durationMs).toBe(2_000);
  vi.setSystemTime(startedAt + 62_000);
  f.emit({ ...frame, revision: 3, turns: [plan, revised, { ...built, status: 'placed', answerId: undefined, items: [] }] });
  expect(answer.items?.map(item => item.id)).toEqual(['plan-7', 'plan-30']);
  expect(answer.status).toBe('running');
  expect(answer.durationMs).toBeUndefined();
  vi.setSystemTime(startedAt + 65_000);
  f.emit({ ...frame, revision: 4, turns: [plan, revised, built] });
  expect(answer.durationMs).toBe(65_000);
  vi.setSystemTime(startedAt + 70_000);
  f.emit({ ...frame, revision: 5, turns: [plan, revised, built] });
  expect(f.controller!.current.messages).toHaveLength(2);
  expect(answer.items?.map(item => item.id)).toEqual(['plan-7', 'plan-30', 'built']);
  expect(answer.tokenUsage?.run).toMatchObject({ totalTokens: 330, calls: 3, updatedAt: '2026-10-16T00:00:00Z' });
  expect(answer.sessionRequestId).toBe(built.requestId);
  expect(answer.entryId).toBe(6);
  await f.finish();
  const saved = JSON.parse(JSON.stringify({ sessions: f.controller!.sessions, activeId: f.controller!.activeId }));
  saved.sessions[0].messages[1].items = built.items;
  saved.sessions[0].messages[1].content = 'Plan executed';
  const reopened = new ConversationController(f.controller!.project, f.runtime, saved, { save: f.save, changed: vi.fn(), log: vi.fn() });
  controllers.push(reopened);
  expect(reopened.current.messages[1].durationMs).toBe(65_000);
  expect(reopened.current.messages[1].items?.map(item => item.id)).toEqual(['plan-7', 'plan-30', 'built']);
  expect(f.runtime.run).toHaveBeenCalledOnce();
});

it.each([false, true])('keeps a terminal owner failure visible and does not resume it on reopen (primary done=%s)', async done => {
  const f = fixture(); await f.start();
  const initial = f.snapshot();
  f.emit({ ...initial, revision: 2, foreground: true,
    tasks: [{ id: 42, conversationId: 1, kind: 'pi.generation', label: 'Model', status: 'running', background: false, stopping: false, blockedOn: [] }],
    turns: [{ ...initial.turns[0], status: done ? 'done' : 'placed' }] });
  expect(f.controller!.running).toBe(true);
  f.emit({ ...initial, revision: 3, turns: [{ ...initial.turns[0], status: done ? 'done' : 'unanswered', reason: done ? undefined : 'aborted' }] });
  f.runs[0].finish({ status: 'failed', result: { error: { message: 'projection unavailable' } } });
  await f.controller!.idle();
  expect(f.controller!.current.messages[1]).toMatchObject({ status: 'failed', error: 'projection unavailable', recovering: false });
  expect(f.controller!.current.agent?.tasks).toEqual([]);
  expect(f.controller!.running).toBe(false); expect(f.controller!.hasRuns).toBe(false);
  const saved = JSON.parse(JSON.stringify({ sessions: f.controller!.sessions, activeId: f.controller!.activeId }));
  f.controller!.dispose();
  const restored = new ConversationController(f.controller!.project, f.runtime, saved, { save: f.save, changed: vi.fn(), log: vi.fn() });
  controllers.push(restored); restored.recover(); await restored.idle();
  expect(f.runtime.run).toHaveBeenCalledOnce();
  expect(restored.current.messages[1]).toMatchObject({ status: 'failed', error: 'projection unavailable' });
  const command = restored.agentCommand(restored.current.id, { type: 'snapshot', requestId: 'inspect-failure' });
  void command.catch(() => undefined);
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  expect(restored.current.messages[1]).toMatchObject({ status: 'failed', error: 'projection unavailable' });
  f.runs[1].emit({ type: 'node_chunk', chunk: { type: 'output_item_start', item: { id: 'agent-session', metadata: { kind: 'agent-session' },
    content: { ...initial, ownerId: 'reopened', revision: 1,
      turns: [{ ...initial.turns[0], status: done ? 'done' : 'unanswered', reason: done ? undefined : 'aborted' }],
      receipts: [{ requestId: 'inspect-failure', conversationId: 1, status: 'accepted' }] } } } });
  await command;
  expect(restored.current.messages[1]).toMatchObject({ status: 'failed', error: 'projection unavailable' });
  f.runs[1].finish({ status: 'failed', result: { error: { message: 'projection unavailable' } } });
  await restored.idle();
});

it('projects follow ups once, preserves the initial answer, and restores reset boundaries', async () => {
  const f = fixture(); await f.start();
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_runId, command) => {
    const receipt = { requestId: command.requestId, conversationId: 1, status: 'accepted' as const };
    f.emit({ ...f.snapshot(), revision: 2, receipts: [receipt], epoch: 1, turns: [...f.snapshot().turns,
      { requestId: 'second', conversationId: 1, prompt: 'Second', mode: 'followUp', status: 'done', epoch: 1, entryId: 4, answerId: 5,
        items: [{ id: 'second-answer', title: 'Output', content: 'Second answer', contentType: 'markdown', collapsed: false }] }] });
    return receipt;
  });
  const input = { text: 'Second', params: { model: 'one' }, attachments: [] };
  await f.controller!.send(input, f.controller!.current, false, 'second');
  await f.controller!.send(input, f.controller!.current, false, 'second');
  expect(f.controller!.current.messages.filter(message => message.role === 'assistant').map(message => message.content)).toEqual(['First answer', 'Second answer']);
  expect(f.controller!.current.messages.at(-1)?.contextEpoch).toBe(1);
  expect(f.runtime.run).toHaveBeenCalledOnce();
  await f.finish();
});

it('retains extension resources and timer checkpoints without changing inline answers', async () => {
  const f = fixture(); await f.start();
  const resources: NonNullable<AgentSessionSnapshot['resources']> = { codeMode: true, storage: 'Custom',
    catalogs: [{ id: 'studio', state: 'ready', tools: ['studio_state'], loaded: ['studio_state'] }],
    environment: { id: 'remote-one', label: 'Remote workspace', remote: true, state: 'ready' },
    extensions: [{ name: 'app', tools: [], tasks: [{ name: 'app.timer', version: 2 }] }],
  };
  const task = { id: 42, conversationId: 1, kind: 'app.timer', label: 'app.timer', status: 'running', background: true, stopping: false, blockedOn: [],
    definitionVersion: 2, wakeAt: Date.now() + 1000, checkpoint: { phase: 'sleep' } };
  f.emit({ ...f.snapshot(), revision: 2, resources, tasks: [task], backgroundCount: 1 });
  expect(f.controller!.current.agent!.resources).toEqual(resources);
  expect(f.controller!.current.agent!.tasks).toEqual([task]);
  expect(f.controller!.current.messages[1]).toMatchObject({ content: 'First answer', status: 'success' });
  expect(f.controller!.current.messages[1].items?.some(item => item.metadata?.kind === 'agent-session')).toBeFalsy();
  const command = { type: 'task' as const, requestId: 'timer', name: 'app.timer', input: { wakeAt: task.wakeAt }, background: true };
  vi.mocked(f.runtime.agentControl!).mockResolvedValue({ requestId: 'timer', conversationId: 1, status: 'accepted', taskId: 43 });
  expect((await f.controller!.agentCommand(f.controller!.current.id, command)).taskId).toBe(43);
  expect(f.runtime.agentControl).toHaveBeenCalledWith(expect.any(String), { ...command, targetId: 1 }, f.controller!.current.id, undefined);
  await f.finish();
});

it('replays an unconfirmed command on an idle owner and releases its waiter on shutdown', async () => {
  const f = fixture(); await f.start(); await f.finish();
  const pending = f.controller!.agentCommand(f.controller!.current.id, { type: 'snapshot', requestId: 'pending' });
  const rejected = expect(pending).rejects.toThrow('closed');
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  expect(vi.mocked(f.runtime.run).mock.calls[1][0].agentCommands).toEqual([expect.objectContaining({ command: { type: 'snapshot', requestId: 'pending', targetId: 1 } })]);
  f.controller!.dispose(); await rejected;
  expect(f.controller!.current.agentCommands).toHaveLength(1);
  await f.finish();
});

it('rebuilds idle workflow settings and refuses to change them while tasks run', async () => {
  const f = fixture(); await f.start();
  const busy = { ...f.snapshot(), revision: 2, tasks: [{ id: 1, conversationId: 1, kind: 'pi.generation', label: 'Model', status: 'running', background: true, stopping: false, blockedOn: [] }] };
  f.emit(busy);
  await expect(f.controller!.send({ text: 'New model', params: { model: 'two' }, attachments: [] })).rejects.toThrow(/active tasks|活动任务/);
  f.emit({ ...f.snapshot(), revision: 3 });
  const sending = f.controller!.send({ text: 'New model', params: { model: 'two' }, attachments: [] }, f.controller!.current, false, 'new-model');
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  f.emit({ ...f.snapshot(), revision: 4, receipts: [{ requestId: 'new-model', conversationId: 1, status: 'accepted' }] });
  await sending;
  expect(f.runtime.cancel).toHaveBeenCalledOnce();
  expect(vi.mocked(f.runtime.run).mock.calls[1][0].args).toEqual(['--model', 'two', '--message', 'First']);
  expect(f.controller!.current.messages[1].status).toBe('success');
  await f.finish();
});

it('opens an independent fork with its own configuration and execution while its source is busy', async () => {
  const f = fixture(); await f.start();
  f.runtime.isolateAgentConversation = vi.fn(async () => ({ replacements: [], files: [] }));
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: command.targetId!, status: 'accepted' }));
  const owner = f.controller.current, initial = f.snapshot();
  const sourceParameters = structuredClone(owner.agentParameters);
  f.emit({ ...initial, revision: 2, foreground: true, conversations: [...initial.conversations,
    { id: 2, parentId: 1, forkEntryId: 2, title: 'Fork', background: false }] });
  const forkId = await f.controller.openAgentConversation(owner.id, 2);
  const fork = f.controller.sessions.find(session => session.id === forkId)!;
  expect(fork.agentOwnerId).toBeUndefined(); expect(fork.agent).toBeUndefined(); expect(sessionRunning(fork)).toBe(false);
  expect(fork.messages.map(message => message.content)).toEqual(['First', 'First answer']);
  expect(fork.messages.every(message => !message.runId && !message.input && !message.pendingInput)).toBe(true);
  expect(await f.controller.openAgentConversation(owner.id, 2)).toBe(forkId);
  await f.controller.send({ text: 'New model here', params: { model: 'two' }, attachments: [] }, fork);
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  expect(vi.mocked(f.runtime.run).mock.calls[1][0]).toMatchObject({ conversationId: forkId, resumeAgent: false, args: ['--model', 'two', '--message', 'New model here'] });
  f.emit({ ...initial, ownerId: 'fork-owner', revision: 1, turns: [] });
  f.runs[0].emit({ type: 'node_chunk', chunk: { type: 'output_item_start', item: { id: 'agent-session', metadata: { kind: 'agent-session' }, content: { ...initial, revision: 100 } } } });
  expect(fork.agent?.ownerId).toBe('fork-owner'); expect(owner.agentParameters).toEqual(sourceParameters);
  expect(f.runtime.cancel).not.toHaveBeenCalled();
  for (const run of f.runs) run.finish({ status: 'success' }); await f.controller.idle();
});

it('upgrades a legacy fork before sending and keeps its pending user queue paused', async () => {
  const f = fixture(); await f.start(); const owner = f.controller.current;
  const original = { id: `wf_${'a'.repeat(32)}`, name: 'image.png', mimeType: 'image/png', size: 1, kind: 'image' as const,
    storage: 'local' as const, createdAt: '2026-01-01T00:00:00Z', conversationId: owner.id, path: '/source/image.png' };
  owner.messages[0].attachments = [original];
  owner.agent!.conversations.push({ id: 2, parentId: 1, forkEntryId: 2, title: 'Legacy fork', background: false });
  const id = await f.controller.openAgentConversation(owner.id, 2);
  const fork = f.controller.sessions.find(session => session.id === id)!;
  const copied = { ...original, id: `wf_${'b'.repeat(32)}`, conversationId: id, path: '/branch/image.png' };
  fork.queuedInputs = [{ id: 'old-input', text: 'Do not auto send', params: {}, attachments: [original], createdAt: 1 }];
  fork.draft = { text: original.path, attachments: [original] };
  f.runtime.isolateAgentConversation = vi.fn(async () => ({ replacements: [{ from: original.id, to: copied.id }, { from: original.path, to: copied.path }], files: [copied] }));
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: command.targetId!, status: 'accepted' }));
  await f.controller.send({ text: 'Explicit new input', params: { model: 'two' }, attachments: [original] }, fork, true);
  expect(fork.agentOwnerId).toBeUndefined(); expect(fork.queuePaused).toBe(true);
  expect(fork.queuedInputs?.map(input => input.text)).toEqual(['Do not auto send']);
  expect(fork.queuedInputs![0].attachments).toEqual([copied]);
  expect(fork.draft).toEqual({ text: copied.path, attachments: [copied] });
  expect(fork.messages[0].attachments).toEqual([copied]);
  expect(owner.messages[0].attachments).toEqual([original]);
  expect(f.runtime.isolateAgentConversation).toHaveBeenCalledOnce();
  const request = vi.mocked(f.runtime.run).mock.calls[1][0];
  expect(request.conversationId).toBe(id); expect(JSON.stringify(request.args)).toContain(copied.id);
  expect(JSON.stringify(request.args)).not.toContain(original.id);
  for (const run of f.runs) run.finish({ status: 'failed' }); await f.controller.idle();
});

it.each(['retry', 'promote', 'withdraw'] as const)('isolates a legacy fork before its %s action resolves historical controls', async action => {
  const f = fixture(); await f.start(); const owner = f.controller.current;
  owner.parameterValues = { '': { model: 'two' } };
  owner.agent!.conversations.push({ id: 2, parentId: 1, forkEntryId: 2, title: 'Legacy fork', background: false });
  const id = await f.controller.openAgentConversation(owner.id, 2);
  const fork = f.controller.sessions.find(session => session.id === id)!;
  fork.queuedInputs = [{ id: 'queued', text: 'Queued follow-up', params: { model: 'two' }, attachments: [], createdAt: 1 }];
  owner.agent!.turns.push({ ...f.snapshot().turns[0], conversationId: 2, requestId: 'queued', prompt: 'Queued follow-up', status: 'queued' });
  f.runtime.isolateAgentConversation = vi.fn(async () => ({ replacements: [], files: [] }));
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: command.targetId!, status: 'accepted' }));
  try {
    if (action === 'retry') {
      await f.controller.retry('missing-answer', fork); expect(f.runtime.isolateAgentConversation).not.toHaveBeenCalled();
      await f.controller.retry(fork.messages.at(-1)!.id!, fork);
    } else if (action === 'promote') await f.controller.promoteQueued('queued', fork);
    else await f.controller.removeQueued('queued', fork);
    expect(fork.agentOwnerId).toBeUndefined(); expect(fork.queuePaused).toBe(true);
    expect(vi.mocked(f.runtime.agentControl!).mock.calls.every(([, command]) => command.type === 'delete' || command.type === 'cancel')).toBe(true);
    if (action === 'withdraw') {
      expect(fork.queuedInputs).toEqual([]); expect(f.runs).toHaveLength(1);
    } else {
      await vi.waitFor(() => expect(f.runs).toHaveLength(2));
      expect(vi.mocked(f.runtime.run).mock.calls[1][0]).toMatchObject({ conversationId: id, resumeAgent: false,
        args: ['--model', 'two', '--message', action === 'retry' ? 'First' : 'Queued follow-up'] });
    }
  } finally {
    for (const run of f.runs) run.finish({ status: 'failed' }); await f.controller.idle();
  }
});

it('preserves legacy forks when deleting their original execution host', async () => {
  const f = fixture(); await f.start(); const owner = f.controller.current;
  owner.agent!.conversations.push({ id: 2, parentId: 1, forkEntryId: 2, title: 'Legacy fork', background: false });
  const forkId = await f.controller.openAgentConversation(owner.id, 2);
  f.runtime.isolateAgentConversation = vi.fn(async () => ({ replacements: [], files: [] }));
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: command.targetId ?? 1, status: 'accepted' }));
  await f.controller.remove(owner.id);
  expect(f.controller.sessions.map(session => session.id)).toEqual([forkId]);
  expect(f.controller.current.agentOwnerId).toBeUndefined();
  expect(f.runtime.deleteConversation).not.toHaveBeenCalledWith(f.controller.project, forkId);
});

it('keeps a legacy fork retryable when retiring its old execution view fails', async () => {
  const f = fixture(); await f.start(); const owner = f.controller.current;
  owner.agent!.conversations.push({ id: 2, parentId: 1, forkEntryId: 2, title: 'Legacy fork', background: false });
  const id = await f.controller.openAgentConversation(owner.id, 2), fork = f.controller.sessions.find(session => session.id === id)!;
  const messages = structuredClone(fork.messages);
  f.runtime.isolateAgentConversation = vi.fn(async () => ({ replacements: [], files: [] }));
  vi.mocked(f.runtime.agentControl!).mockRejectedValueOnce(new Error('Retirement transport failed'));
  const input = { text: 'New branch input', params: { model: 'two' }, attachments: [] };
  await expect(f.controller.send(input, fork)).rejects.toThrow('Retirement transport failed');
  expect(fork.agentOwnerId).toBe(owner.id); expect(fork.messages).toEqual(messages); expect(f.runs).toHaveLength(1);
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: command.targetId!, status: 'accepted' }));
  await f.controller.send(input, fork); expect(fork.agentOwnerId).toBeUndefined();
  for (const run of f.runs) run.finish({ status: 'failed' }); await f.controller.idle();
});

it('waits for an in-progress fork migration save before admitting concurrent input', async () => {
  const f = fixture(); await f.start(); const owner = f.controller.current;
  owner.agent!.conversations.push({ id: 2, parentId: 1, forkEntryId: 2, title: 'Legacy fork', background: false });
  const id = await f.controller.openAgentConversation(owner.id, 2), fork = f.controller.sessions.find(session => session.id === id)!;
  f.runtime.isolateAgentConversation = vi.fn(async () => ({ replacements: [], files: [] }));
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: command.targetId!, status: 'accepted' }));
  let release!: () => void;
  const saving = new Promise<void>(resolve => { release = resolve; });
  f.save.mockImplementation(async () => { if (!fork.agentOwnerId && !fork.activeRunId) await saving; });
  const first = f.controller.send({ text: 'First new input', params: {}, attachments: [] }, fork);
  let second: Promise<void> | undefined;
  try {
    await vi.waitFor(() => expect(fork.agentOwnerId).toBeUndefined());
    second = f.controller.send({ text: 'Second new input', params: {}, attachments: [] }, fork);
    await Promise.resolve(); expect(f.runs).toHaveLength(1);
    release(); await Promise.all([first, second]);
    expect(f.runtime.isolateAgentConversation).toHaveBeenCalledOnce();
    expect(f.runs).toHaveLength(2); expect(fork.queuedInputs).toMatchObject([{ text: 'Second new input' }]);
  } finally {
    release(); await Promise.allSettled([first, second]);
    for (const run of f.runs) run.finish({ status: 'failed' }); await f.controller.idle();
  }
});

it('deletes a root together with its dependent views after joining the worker', async () => {
  const f = fixture(); await f.start();
  const owner = f.controller!.current;
  owner.agent!.conversations.push({ id: 2, parentId: 1, forkEntryId: 2, title: 'Fork', background: false });
  const forkId = await f.controller!.openAgentConversation(owner.id, 2);
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_runId, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted' }));
  await f.controller!.remove(owner.id);
  expect(f.controller!.sessions.some(session => session.id === forkId || session.agentOwnerId === owner.id)).toBe(false);
  expect(f.runtime.cancel).toHaveBeenCalledOnce();
  expect(f.runtime.deleteConversation).toHaveBeenCalledWith(f.controller!.project, forkId);
  expect(f.runtime.deleteConversation).toHaveBeenCalledWith(f.controller!.project, owner.id);
});

it('interrupts the owned worker promptly when durable Stop never confirms and ignores late output', async () => {
  vi.useFakeTimers();
  const f = fixture(); await f.start('placed');
  const owner = f.controller.current, runId = owner.activeRunId;
  owner.queuedInputs = [{ id: 'queued', text: 'Retain me', params: {}, attachments: [], createdAt: 1, hostQueued: true }];
  vi.mocked(f.runtime.agentControl!).mockImplementation(() => new Promise(() => {}));
  const stopped = f.controller.stop(owner, 'prompt-stop');
  expect(owner.messages[1].cancelRequested).toBe(true);
  const before = structuredClone(owner.messages[1].items);
  f.runs[0].emit({ type: 'node_chunk', chunk: { type: 'output_item_start', item: { id: 'late', content: 'Late output', contentType: 'markdown' } } });
  expect(owner.messages[1].items).toEqual(before);
  await vi.advanceTimersByTimeAsync(1000);
  await stopped;
  expect(f.runtime.agentControl).toHaveBeenCalledExactlyOnceWith(runId,
    expect.objectContaining({ type: 'cancel', scope: 'all', requestId: 'prompt-stop' }), owner.id, undefined);
  expect(f.runtime.cancel).toHaveBeenCalledExactlyOnceWith(runId);
  expect(f.runtime.cancelConversation).toHaveBeenCalledWith(f.controller.project, owner.id);
  expect(f.controller.hasRuns).toBe(false); expect(f.controller.running).toBe(false);
  expect(owner.queuedInputs).toMatchObject([{ id: 'queued', hostQueued: true }]); expect(owner.queuePaused).toBe(true);
  expect(owner.agentCommands).toEqual([]);
  await vi.advanceTimersByTimeAsync(135_000);
  expect(f.runtime.agentControl).toHaveBeenCalledOnce();
});

it('interrupts execution while a slow history checkpoint is still pending', async () => {
  vi.useFakeTimers();
  const f = fixture(); await f.start('placed');
  const owner = f.controller.current, runId = owner.activeRunId;
  let release!: () => void;
  f.save.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  const stopped = f.controller.stop(owner, 'stop-during-save');
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.runtime.cancel).toHaveBeenCalledExactlyOnceWith(runId);
    expect(owner.activeRunId).toBeUndefined(); expect(f.runs).toHaveLength(1);
    expect(f.controller.running).toBe(false); expect(owner.messages[1].status).toBe('aborted');
  } finally { release?.(); }
  await stopped;
  expect(f.controller.hasRuns).toBe(false);
});

it('keeps a newer execution active when an older Stop finishes saving', async () => {
  vi.useFakeTimers();
  const f = fixture(); await f.start('placed');
  const owner = f.controller.current;
  let release!: () => void;
  f.save.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  const stopped = f.controller.stop(owner, 'older-stop');
  try {
    await vi.advanceTimersByTimeAsync(1000);
    owner.activeRunId = 'newer-run'; delete owner.agentInterrupted;
    owner.agent = { ...owner.agent!, ownerId: 'newer-owner', foreground: true, turns: [{
      requestId: 'newer-input', conversationId: 1, prompt: 'Next', mode: 'followUp', status: 'placed', epoch: 0, items: [],
    }] };
    owner.messages.push({ id: 'newer-reply', role: 'assistant', content: '', status: 'running', sessionRequestId: 'newer-input', sessionConversationId: 1 });
  } finally { release?.(); }
  await stopped;
  expect(owner.messages.at(-1)?.status).toBe('running'); expect(owner.agentInterrupted).toBeUndefined();
  expect(f.controller.running).toBe(true);
});

it('does not restart an owner that exits while its Stop intent is being saved', async () => {
  const f = fixture(); await f.start('placed');
  const owner = f.controller.current, runId = owner.activeRunId;
  let release!: () => void;
  f.save.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  const stopped = f.controller.stop(owner, 'stop-during-exit');
  try {
    await vi.waitFor(() => expect(release).toBeDefined());
    f.runs[0].finish({ status: 'aborted' });
    await vi.waitFor(() => expect(owner.activeRunId).toBeUndefined());
  } finally { release?.(); }
  await stopped;
  expect(f.runs).toHaveLength(1); expect(f.runtime.agentControl).not.toHaveBeenCalled();
  expect(f.runtime.cancel).toHaveBeenCalledExactlyOnceWith(runId); expect(f.controller.hasRuns).toBe(false);
});

it('keeps the parent worker alive while a scoped child Stop awaits confirmation', async () => {
  vi.useFakeTimers();
  const f = fixture(); await f.start('placed');
  const owner = f.controller.current, initial = f.snapshot();
  f.emit({ ...initial, revision: 2, foreground: true,
    conversations: [...initial.conversations, { id: 2, parentId: 1, title: 'Owned child', background: true }],
    turns: [...initial.turns, { requestId: 'child', conversationId: 2, prompt: 'Work', mode: 'followUp', status: 'placed', epoch: 0, entryId: 3, items: [] }] });
  const childId = await f.controller.openAgentConversation(owner.id, 2);
  const child = f.controller.sessions.find(session => session.id === childId)!;
  let accept!: () => void;
  vi.mocked(f.runtime.agentControl!).mockImplementation((_run, command) => new Promise(resolve => {
    accept = () => resolve({ requestId: command.requestId, conversationId: 2, status: 'accepted' });
  }));
  const stopped = f.controller.stop(child, 'child-stop');
  await vi.advanceTimersByTimeAsync(1500);
  expect(f.runtime.cancel).not.toHaveBeenCalled();
  expect(f.runtime.agentControl).toHaveBeenCalledWith(owner.activeRunId,
    expect.objectContaining({ type: 'cancel', targetId: 2, requestId: 'child-stop' }), child.id, undefined);
  accept(); await stopped;
  expect(f.runtime.cancel).not.toHaveBeenCalled(); await f.finish();
});

it('joins the owner and clears parked work when its durable stop command fails', async () => {
  const f = fixture(); await f.start('placed');
  vi.mocked(f.runtime.agentControl!).mockRejectedValue(new Error('Control transport failed'));
  await expect(f.controller!.stop()).rejects.toThrow('Control transport failed');
  expect(f.runtime.cancel).toHaveBeenCalledOnce();
  expect(f.runtime.cancelConversation).toHaveBeenCalledWith(f.controller!.project, f.controller!.current.id);
  expect(f.controller!.hasRuns).toBe(false);
  expect(f.controller!.current.activeRunId).toBeUndefined();
});

it('deletes owned child views with their fork while retaining independent forks', async () => {
  const f = fixture(); await f.start();
  const owner = f.controller!.current;
  owner.agent!.conversations.push(
    { id: 2, parentId: 1, forkEntryId: 2, title: 'Fork', background: false },
    { id: 3, parentId: 2, title: 'Owned child', background: true },
    { id: 4, parentId: 2, forkEntryId: 3, title: 'Independent fork', background: false },
  );
  const fork = await f.controller!.openAgentConversation(owner.id, 2);
  const child = await f.controller!.openAgentConversation(owner.id, 3);
  const independent = await f.controller!.openAgentConversation(owner.id, 4);
  await f.controller!.select(child);
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_runId, command) => ({ requestId: command.requestId, conversationId: 2, status: 'accepted' }));
  await f.controller!.remove(fork);
  expect(f.controller!.sessions.map(session => session.id)).toEqual([owner.id, independent]);
  expect(f.controller!.activeId).toBe(owner.id);
  expect(f.runtime.deleteConversation).toHaveBeenCalledWith(f.controller!.project, fork);
  expect(f.runtime.deleteConversation).toHaveBeenCalledWith(f.controller!.project, child);
  expect(f.runtime.cancel).not.toHaveBeenCalled();
  await f.finish();
});

it('submits file and folder references to a running Core Agent and retains their presentation after consumption', async () => {
  const f = fixture(); await f.start();
  const references = [{ path: '/workspace/folder', name: 'folder', kind: 'directory' as const }, { path: '/tmp/notes.txt', name: 'notes.txt', kind: 'file' as const }];
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_runId, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted' }));
  await f.controller!.send({ text: 'Inspect these', params: { model: 'one' }, attachments: [], references }, f.controller!.current, false, 'paths-input');
  expect(f.runtime.agentControl).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ type: 'submit', prompt: conversationPrompt('Inspect these', references), requestId: 'paths-input' }), f.controller!.current.id, []);
  const first = f.snapshot();
  f.emit({ ...first, revision: 2, turns: [...first.turns, { requestId: 'paths-input', conversationId: 1, prompt: conversationPrompt('Inspect these', references), mode: 'followUp', status: 'done', epoch: 0, entryId: 3, answerId: 4, items: [] }] });
  expect(f.controller!.current.messages.find(message => message.role === 'user' && message.content === 'Inspect these')).toMatchObject({ references });
  expect(f.controller!.current.draft?.references).toBeUndefined(); await f.finish();
});

it('retains queued image metadata after acknowledgement and projects it when Harness consumes the input', async () => {
  const f = fixture(); await f.start();
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_runId, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted' }));
  const attachments = [{ id: 'image', name: 'diagram.png', mimeType: 'image/png', size: 3, kind: 'image' as const, storage: 'local' as const, createdAt: '2026-10-15T00:00:00Z' }];
  await f.controller!.send({ text: 'Inspect image', params: { model: 'one' }, attachments }, f.controller!.current, false, 'image-input');
  expect(vi.mocked(f.runtime.agentControl!).mock.calls.at(-1)?.[1]).toMatchObject({ type: 'submit', mode: 'followUp' });
  expect(f.controller!.current.agentCommands).toEqual([]);
  const turn = { requestId: 'image-input', conversationId: 1, prompt: 'Inspect image', mode: 'followUp' as const, status: 'queued' as const, epoch: 0, items: [] };
  f.emit({ ...f.snapshot(), revision: 2, turns: [...f.snapshot().turns, turn] });
  expect(f.controller!.current.queuedInputs?.[0].attachments).toEqual(attachments);
  f.emit({ ...f.snapshot(), revision: 3, turns: [...f.snapshot().turns, { ...turn, status: 'done', entryId: 4, answerId: 5 }] });
  expect(f.controller!.current.messages.find(message => message.role === 'user' && message.content === 'Inspect image')?.attachments).toEqual(attachments);
  expect(f.controller!.current.agentInputs).toEqual({});
  await f.finish();
});

it('sends only supported image bytes to a running Agent and includes the other attachments as paths', async () => {
  const f = fixture(); f.controller.project.conversation!.attachments = { images: true, files: true, videos: true }; await f.start('placed');
  const image: Attachment = { id: 'image', name: 'screenshot.png', kind: 'image', mimeType: 'image/png', size: 3, storage: 'local', createdAt: '' };
  const zip: Attachment = { ...image, id: 'archive', name: 'archive.zip', kind: 'file', mimeType: 'application/zip', path: '/tmp/files/archive.zip' };
  const svg: Attachment = { ...image, id: 'vector', name: 'vector.svg', mimeType: 'image/svg+xml', path: '/tmp/files/vector.svg' };
  const video: Attachment = { ...zip, id: 'video', name: 'video.mp4', mimeType: 'video/mp4', path: '/tmp/files/video.mp4' };
  const references = [{ kind: 'file' as const, path: zip.path!, name: zip.name }];
  const attachments = [image, zip, svg, video];
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_runId, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted' }));
  const entry = f.controller.current;
  await f.controller.send({ text: '', params: { model: 'one' }, attachments, references }, entry, false, 'files-input', 'steer');
  expect(f.runtime.agentControl).toHaveBeenCalledWith(entry.activeRunId, {
    type: 'submit', requestId: 'files-input', mode: 'steer', targetId: 1,
    prompt: conversationPrompt('', references, [svg.path!, video.path!]),
  }, entry.id, [image]);
  expect(entry.agentInputs?.['files-input']).toMatchObject({ attachments, references });
  await f.finish();
});

it.each(['placed', 'done', 'unanswered'] as const)('keeps consumed queue messages before their %s answer through streaming and history recovery', async status => {
  const f = fixture(); await f.start('placed');
  const initial = f.snapshot(), answer = f.controller.current.messages[1];
  const original = { ...initial.turns[0], status: 'placed' as const, answerId: undefined };
  const first: AgentSessionTurn = { requestId: 'first-steer', conversationId: 1, prompt: 'First correction', mode: 'steer', status: 'queued', epoch: 0, items: [] };
  const second: AgentSessionTurn = { ...first, requestId: 'second-steer', prompt: 'Second correction' };
  f.emit({ ...initial, revision: 2, foreground: true, turns: [original, first, second] });
  expect(f.controller.current.messages).toHaveLength(2);
  expect(f.controller.current.queuedInputs?.map(input => input.text)).toEqual(['First correction', 'Second correction']);
  const placed = [{ ...first, status: 'placed' as const, entryId: 3 }, { ...second, status: 'placed' as const, entryId: 5 }];
  const expected = [f.controller.current.messages[0].id, 'steer:first-steer', 'steer:second-steer', answer.id];
  // Submission order can differ from the order in which inputs were consumed.
  const frame = { ...initial, foreground: true, turns: [original, ...[...placed].reverse()] };
  f.emit({ ...frame, revision: 3 });
  expect(f.controller.current.queuedInputs).toEqual([]);
  expect(f.controller.current.messages.map(message => message.id)).toEqual(expected);
  expect(f.controller.current.messages.at(-1)).toBe(answer);
  const updated = { ...original, items: [...original.items, { id: 'continued', title: 'Output', content: 'Continued after correction', contentType: 'markdown' as const }] };
  f.emit({ ...frame, revision: 4, turns: [updated, ...placed] });
  expect(f.controller.current.messages.map(message => message.id)).toEqual(expected);
  expect(answer.content).toContain('Continued after correction');
  f.controller.current.queuePaused = true;
  f.emit({ ...frame, revision: 5, foreground: status === 'placed', turns: [
    { ...updated, status, ...(status === 'placed' ? {} : status === 'done' ? { answerId: 7 } : { reason: 'aborted' }) },
    ...placed.map(turn => ({ ...turn, status, ...(status === 'done' ? { answerId: 7 } : {}) })),
  ] });
  expect(f.controller.current.messages.map(message => message.id)).toEqual(expected);
  // Repair a checkpoint from an older host, where steered bubbles followed the answer.
  const saved = structuredClone({ sessions: f.controller.sessions, activeId: f.controller.current.id, selectionVersion: 1 });
  saved.sessions[0].messages = [saved.sessions[0].messages[0], saved.sessions[0].messages[3], ...saved.sessions[0].messages.slice(1, 3)];
  const reopened = new ConversationController(f.controller.project, f.runtime, saved, { save: vi.fn(), changed: vi.fn(), log: vi.fn() }); controllers.push(reopened);
  expect(reopened.current.messages.map(message => message.id)).toEqual(expected);
  reopened.restoreAgentState();
  expect(reopened.current.messages.map(message => message.id)).toEqual(expected);
  if (status !== 'placed') {
    const send = vi.spyOn(f.controller, 'send').mockResolvedValue();
    await f.controller.retry(answer.id!);
    expect(send).toHaveBeenCalledWith(f.controller.current.messages[0].input, f.controller.current, true);
  }
  await f.finish();
});

it('places a consumed queue message before its follow-up answer while retaining earlier history', async () => {
  const f = fixture(); await f.start();
  const initial = f.snapshot(), history = [...f.controller.current.messages];
  const followUp: AgentSessionTurn = { requestId: 'follow-up', conversationId: 1, prompt: 'Next task', mode: 'followUp', status: 'placed', epoch: 0, entryId: 3, items: [] };
  const steer: AgentSessionTurn = { ...followUp, requestId: 'follow-up-correction', prompt: 'Correct the next task', mode: 'steer', entryId: 5 };
  f.emit({ ...initial, revision: 2, foreground: true, turns: [...initial.turns, followUp, steer] });
  const messages = f.controller.current.messages;
  expect(messages.slice(0, 2)).toEqual(history);
  expect(messages.slice(2).map(message => message.role)).toEqual(['user', 'user', 'assistant']);
  expect(messages.slice(2, 4).map(message => message.content)).toEqual(['Next task', 'Correct the next task']);
  expect(messages.at(-1)).toMatchObject({ sessionRequestId: 'follow-up', status: 'running' });
  await f.finish();
});

it.each([false, true])('promotes a durable queued input without restarting its owner or changing the draft (foreground=%s)', async foreground => {
  const f = fixture(); await f.start();
  const attachments = [{ id: 'image', name: 'diagram.png', mimeType: 'image/png', size: 3, kind: 'image' as const, storage: 'local' as const, createdAt: '2026-10-15T00:00:00Z' }];
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_runId, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted' }));
  await f.controller!.send({ text: 'Queued image', params: { model: 'one' }, attachments }, f.controller!.current, false, 'queued-image');
  const turn = { requestId: 'queued-image', conversationId: 1, prompt: 'Queued image', mode: 'followUp' as const, status: 'queued' as const, epoch: 0, items: [] };
  f.emit({ ...f.snapshot(), revision: 2, foreground, turns: [...f.snapshot().turns, turn] });
  await f.controller!.updateDraft(f.controller!.current.id, 'Keep this draft', attachments);
  await f.controller!.promoteQueued('queued-image');
  expect(vi.mocked(f.runtime.agentControl!).mock.calls.at(-1)?.[1]).toMatchObject({ type: 'promote', inputId: 'queued-image', targetId: 1 });
  expect(f.controller!.current.queuedInputs?.[0].attachments).toEqual(attachments);
  expect(f.controller!.current.draft).toMatchObject({ text: 'Keep this draft', attachments });
  expect(f.runtime.cancel).not.toHaveBeenCalled(); expect(f.runtime.run).toHaveBeenCalledOnce();
  f.emit({ ...f.snapshot(), revision: 3, foreground, turns: [...f.snapshot().turns, { ...turn, mode: 'steer', status: 'placed', entryId: 4 }] });
  expect(f.controller!.current.queuedInputs).toEqual([]);
  expect(f.controller!.current.messages.find(message => message.status === 'steer')).toMatchObject({ content: 'Queued image', attachments,
    sessionRequestId: 'queued-image', sessionConversationId: 1, input: { text: 'Queued image', params: { model: 'one' }, attachments } });
  expect(f.controller!.current.draft?.text).toBe('Keep this draft');
  await f.finish();
});

it.each(['removeQueued', 'promoteQueued'] as const)('waits for a durable %s receipt using the supplied request identity without changing the draft or owner', async method => {
  const f = fixture(); await f.start();
  const initial = f.snapshot();
  f.emit({ ...initial, revision: 2, turns: [...initial.turns,
    { requestId: 'queued', conversationId: 1, prompt: 'Keep my input', mode: 'followUp', status: 'queued', epoch: 0, items: [] }] });
  await f.controller!.updateDraft(f.controller!.current.id, 'Next draft', []);
  let accept!: (receipt: AgentSessionReceipt) => void;
  vi.mocked(f.runtime.agentControl!).mockImplementation(() => new Promise(resolve => { accept = resolve; }));
  const pending = f.controller[method]('queued', f.controller!.current, 'queue-action');
  await vi.waitFor(() => expect(f.runtime.agentControl).toHaveBeenCalledOnce());
  expect(vi.mocked(f.runtime.agentControl!).mock.calls[0][1]).toMatchObject({
    type: method === 'removeQueued' ? 'withdraw' : 'promote', requestId: 'queue-action', inputId: 'queued', targetId: 1,
  });
  expect(f.controller!.current.queuedInputs?.[0].text).toBe('Keep my input');
  expect(f.controller!.current.draft?.text).toBe('Next draft');
  expect(f.runtime.cancel).not.toHaveBeenCalled(); expect(f.runtime.run).toHaveBeenCalledOnce();
  accept({ requestId: 'queue-action', conversationId: 1, status: 'accepted' }); await pending;
  expect(f.controller!.current.agentCommands).toEqual([]); expect(f.controller!.current.draft?.text).toBe('Next draft');
  await f.finish();
});

it('never starts Harness queued inputs through the old host queue when its owner exits', async () => {
  const f = fixture(); await f.start();
  f.emit({ ...f.snapshot(), revision: 2, turns: [...f.snapshot().turns,
    { requestId: 'still-queued', conversationId: 1, prompt: 'Next', mode: 'followUp', status: 'queued', epoch: 0, items: [] }] });
  await f.finish();
  expect(f.controller!.current.queuedInputs).toHaveLength(1);
  expect(f.runtime.run).toHaveBeenCalledOnce();
  expect(f.controller!.hasRuns).toBe(false);
});

it('keeps only the latest session snapshot instead of persisting every streaming frame in trace history', async () => {
  const f = fixture(); await f.start();
  for (let revision = 2; revision <= 50; revision++) {
    f.emit({ ...f.snapshot(), revision });
    f.runs[0].emit({ type: 'node_chunk', chunk: { type: 'output_item_end', itemId: 'agent-session' } });
  }
  f.runs[0].emit({ type: 'node_started', nodeName: 'agent' });
  expect(f.controller!.current.agent?.revision).toBe(50);
  expect(f.controller!.current.messages[1].events).toEqual([{ type: 'node_started', nodeName: 'agent' }]);
  await f.finish();
});

it('reopens a saved Harness queue even when no task or command was recorded in the last snapshot', async () => {
  const f = fixture(); await f.start();
  f.emit({ ...f.snapshot(), revision: 2, turns: [...f.snapshot().turns,
    { requestId: 'waiting', conversationId: 1, prompt: 'Continue', mode: 'followUp', status: 'queued', epoch: 0, items: [] }] });
  await f.finish();
  const saved = JSON.parse(JSON.stringify({ sessions: f.controller!.sessions, activeId: f.controller!.activeId }));
  f.controller!.dispose();
  const restored = new ConversationController(f.controller!.project, f.runtime, saved, { save: f.save, changed: vi.fn(), log: vi.fn() });
  controllers.push(restored); restored.recover();
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  expect(vi.mocked(f.runtime.run).mock.calls[1][0].args).toEqual(['--model', 'one', '--message', 'First']);
  f.runs[1].finish({ status: 'success' }); await restored.idle();
});

it('restores fork history and its source when the fork receipt was lost before creating a host view', async () => {
  const f = fixture(); await f.start();
  const owner = f.controller!.current;
  f.emit({ ...f.snapshot(), revision: 2, conversations: [...f.snapshot().conversations,
    { id: 2, parentId: 1, forkEntryId: 2, title: 'Recovered fork', background: false }] });
  const id = await f.controller!.openAgentConversation(owner.id, 2);
  const fork = f.controller!.sessions.find(session => session.id === id)!;
  expect(fork.messages.map(message => message.content)).toEqual(['First', 'First answer']);
  expect(fork.forkSource).toEqual({ sessionId: owner.id, entryId: 2 });
  await f.controller!.openAgentConversation(owner.id, 2);
  expect(fork.messages).toHaveLength(2);
  await f.finish();
});

it.each(['live', 'reopened', 'missing context', 'owner busy', 'persistent'])('changes fork effort through its own configuration without retiring the owner (%s)', async state => {
  const effort = state === 'persistent' ? 'persistent' : 'xhigh';
  const reopened = state === 'reopened';
  const f = fixture();
  f.controller.project.fields.push({ name: 'effort', flag: '--effort', type: 'string', defaultValue: 'high' });
  await f.start();
  const initial = f.snapshot();
  const configuration = { ...initial.configuration, effort: 'high' };
  let frame: AgentSessionSnapshot = { ...initial, revision: 2, configuration, foreground: state === 'owner busy',
    conversations: [...initial.conversations, { id: 679, parentId: 1, forkEntryId: 2, title: 'Fork', background: false }],
    contexts: (state === 'missing context' ? [1] : [1, 679]).map(conversationId => ({ conversationId, foreground: state === 'owner busy' && conversationId === 1, backgroundCount: 0, epoch: 0,
      configuration: { ...configuration }, prompt: initial.prompt, plan: initial.plan })) };
  f.emit(frame);
  const forkId = await f.controller.openAgentConversation(f.controller.current.id, 679);
  let controller = f.controller;
  if (reopened) {
    await f.finish();
    const saved = JSON.parse(JSON.stringify({ sessions: controller.sessions, activeId: forkId, selectionVersion: 1 }));
    controller.dispose();
    controller = new ConversationController(f.controller.project, f.runtime, saved, { save: f.save, changed: vi.fn(), log: vi.fn() });
    controllers.push(controller);
  }
  const fork = controller.sessions.find(session => session.id === forkId)!;
  const owner = controller.sessions.find(session => session.id === fork.agentOwnerId)!;
  const committed = JSON.parse(JSON.stringify(owner.agentParameters));
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => {
    if (command.type === 'snapshot') {
      frame = { ...frame, revision: frame.revision + 1, contexts: [...frame.contexts, { ...frame.contexts[0], conversationId: 679 }] };
      f.emit(frame);
    }
    if (command.type === 'configure') {
      frame = { ...frame, revision: frame.revision + 1, contexts: frame.contexts.map(context => context.conversationId === 679
        ? { ...context, configuration: { ...context.configuration, effort: command.effort!, version: command.expectedVersion + 1 } } : context) };
      f.emit(frame);
    }
    return { requestId: command.requestId, conversationId: command.targetId!, status: 'accepted' };
  });
  const sending = controller.send({ text: 'Continue here', params: { model: 'one', effort }, attachments: [] }, fork, false, 'fork-effort');
  if (reopened) {
    await vi.waitFor(() => expect(f.runs).toHaveLength(2));
    const replay = vi.mocked(f.runtime.run).mock.calls[1][0];
    expect(replay).toMatchObject({ conversationId: owner.id, resumeAgent: true });
    const command = replay.agentCommands![0].command;
    expect(command).toMatchObject({ type: 'configure', targetId: 679, effort, expectedVersion: 0 });
    frame = { ...frame, ownerId: 'reconnected', revision: 1, receipts: [{ requestId: command.requestId, conversationId: 679, status: 'accepted' }],
      contexts: frame.contexts.map(context => context.conversationId === 679 ? { ...context, configuration: { ...context.configuration, version: 1, effort } } : context) };
    f.emit(frame);
  }
  await sending;
  expect(owner.agentParameters).toEqual(committed);
  expect(owner.agent!.configuration.effort).toBe('high');
  expect(owner.agent!.contexts.find(context => context.conversationId === 679)!.configuration.effort).toBe(effort);
  expect(f.runtime.cancel).not.toHaveBeenCalled();
  expect(f.runtime.agentControl).toHaveBeenLastCalledWith(owner.activeRunId,
    { type: 'submit', targetId: 679, requestId: 'fork-effort', prompt: 'Continue here', mode: 'followUp' }, fork.id, []);
  await controller.send({ text: 'Continue again', params: { model: 'one', effort }, attachments: [] }, fork);
  expect(vi.mocked(f.runtime.agentControl!).mock.calls.filter(([, command]) => command.type === 'configure')).toHaveLength(reopened ? 0 : 1);
  await controller.send({ text: 'Return to high', params: { model: 'one', effort: 'high' }, attachments: [] }, fork);
  expect(vi.mocked(f.runtime.agentControl!).mock.calls.filter(([, command]) => command.type === 'configure')).toHaveLength(reopened ? 1 : 2);
  expect(owner.agent!.contexts.find(context => context.conversationId === 679)!.configuration).toMatchObject({ effort: 'high', version: 2 });
  expect(owner.agentParameters).toEqual(committed); expect(f.runtime.cancel).not.toHaveBeenCalled();
  f.runs.at(-1)!.finish({ status: 'success' }); await controller.idle();
});

it('keeps workflow and managed-child settings protected when fork effort is independently editable', async () => {
  const f = fixture(); f.controller.project.fields.push({ name: 'effort', flag: '--effort', type: 'string', defaultValue: 'high' });
  await f.start(); const initial = f.snapshot();
  f.emit({ ...initial, revision: 2, conversations: [...initial.conversations,
    { id: 2, parentId: 1, forkEntryId: 2, title: 'Fork', background: false }, { id: 3, parentId: 1, title: 'Managed worker', background: false }] });
  for (const conversationId of [2, 3]) {
    const id = await f.controller.openAgentConversation(f.controller.current.id, conversationId);
    const entry = f.controller.sessions.find(session => session.id === id)!;
    await expect(f.controller.send({ text: 'New settings', params: { model: conversationId === 2 ? 'two' : 'one', effort: 'xhigh' }, attachments: [] }, entry))
      .rejects.toThrow(/main conversation|主会话/);
  }
  expect(f.runtime.agentControl).not.toHaveBeenCalled(); expect(f.runtime.cancel).not.toHaveBeenCalled();
  await f.finish();
});

it.each(['fork', 'owner'])('isolates equal command identities across a second %s', async scope => {
  const f = fixture(); await f.start();
  const first = f.controller!.current;
  let secondId: string;
  if (scope === 'fork') {
    f.emit({ ...f.snapshot(), revision: 2, conversations: [...f.snapshot().conversations,
      { id: 2, parentId: 1, forkEntryId: 2, title: 'Fork', background: false }] });
    secondId = await f.controller!.openAgentConversation(first.id, 2);
  } else {
    await f.controller!.create();
    await f.controller!.send({ text: 'First', params: { model: 'one' }, attachments: [] });
    await vi.waitFor(() => expect(f.runs).toHaveLength(2)); f.emit(f.snapshot());
    secondId = f.controller!.current.id;
  }
  const accepted: { resolve(value: AgentSessionReceipt): void; command: AgentSessionCommand }[] = [];
  vi.mocked(f.runtime.agentControl!).mockImplementation((_run, command) => new Promise(resolve => accepted.push({ resolve, command })));
  const command = { type: 'plan' as const, requestId: 'same-id', expectedVersion: 0, items: [] };
  const one = f.controller!.agentCommand(first.id, command);
  const duplicate = f.controller!.agentCommand(first.id, { items: [], expectedVersion: 0, requestId: 'same-id', type: 'plan' });
  void duplicate.catch(() => undefined);
  const two = f.controller!.agentCommand(secondId, command);
  try {
    await vi.waitFor(() => expect(accepted).toHaveLength(2));
    await expect(f.controller!.agentCommand(first.id, { ...command, expectedVersion: 1 })).rejects.toThrow('another command');
    accepted[0].resolve({ requestId: 'same-id', conversationId: 1, status: 'accepted', taskId: 11 });
    expect((await one).taskId).toBe(11);
    expect((await duplicate).taskId).toBe(11);
    expect(f.controller!.sessions.find(session => session.id === secondId)?.agentCommands).toHaveLength(1);
    accepted[1].resolve({ requestId: 'same-id', conversationId: scope === 'fork' ? 2 : 1, status: 'accepted', taskId: 22 });
    expect((await two).taskId).toBe(22);
  } finally {
    for (const pending of accepted) pending.resolve({ requestId: 'same-id', conversationId: pending.command.targetId!, status: 'accepted' });
    await Promise.allSettled([one, two, duplicate]);
    for (const run of f.runs) run.finish({ status: 'success' });
    await f.controller!.idle();
  }
});

it('retains interrupted commands for recovery without confusing another target with the same request identity', async () => {
  const f = fixture(); await f.start();
  const owner = f.controller!.current;
  f.emit({ ...f.snapshot(), revision: 2, conversations: [...f.snapshot().conversations,
    { id: 2, parentId: 1, forkEntryId: 2, title: 'Fork', background: false }] });
  const forkId = await f.controller!.openAgentConversation(owner.id, 2);
  vi.mocked(f.runtime.agentControl!).mockImplementation(() => new Promise(() => {}));
  const command = { type: 'plan' as const, requestId: 'same-id', expectedVersion: 0, items: [] };
  const one = f.controller!.agentCommand(owner.id, command);
  let resolved = false; void one.then(() => { resolved = true; });
  const two = f.controller!.agentCommand(forkId, command);
  await vi.waitFor(() => expect(f.runtime.agentControl).toHaveBeenCalledTimes(2));
  f.runs[0].emit({ type: 'agent_command_failed', requestId: 'same-id', targetId: 1, message: 'Interrupted', code: 'STEAMHARNESS_WORKER_INTERRUPTED' });
  await Promise.resolve(); expect(resolved).toBe(false);
  expect(owner.agentCommands).toHaveLength(1);
  const receipt = { requestId: 'same-id', conversationId: 2, status: 'accepted' as const };
  f.emit({ ...f.snapshot(), revision: 3, receipts: [receipt] });
  expect(await two).toEqual(receipt);
  expect(owner.agentCommands).toHaveLength(1);
  expect(f.controller!.sessions.find(session => session.id === forkId)?.agentCommands).toEqual([]);
  const recovered = { requestId: 'same-id', conversationId: 1, status: 'accepted' as const };
  f.emit({ ...f.snapshot(), revision: 4, receipts: [recovered] });
  expect(await one).toEqual(recovered);
  await f.finish();
});

it.each(['AGENT_NOT_READY', 'STEAMHARNESS_WORKER_INTERRUPTED', 'ECONNRESET', 'timeout', 'http'])(
  'automatically confirms a %s follow-up using its original identity and continues its answer', async failure => {
    vi.useFakeTimers(); const f = fixture(); await f.start();
    const owner = f.controller.current, initial = f.snapshot();
    const receipt = { requestId: 'retry-confirmation', conversationId: 1, status: 'accepted' as const };
    vi.mocked(f.runtime.agentControl!).mockImplementationOnce(() => failure === 'timeout' ? new Promise(() => {})
      : Promise.reject(Object.assign(new Error('Temporary command transport failure'), failure === 'http' ? { status: 503 } : { code: failure })))
      .mockImplementationOnce(async () => receipt);
    const sending = f.controller.send({ text: 'Continue', params: { model: 'one' }, attachments: [] }, owner, false, receipt.requestId);
    await vi.advanceTimersByTimeAsync(failure === 'timeout' ? 30_500 : 500);
    await sending;
    const commands = vi.mocked(f.runtime.agentControl!).mock.calls.map(call => call[1]);
    expect(commands).toHaveLength(2); expect(commands[1]).toEqual(commands[0]);
    expect(owner.agentCommands).toEqual([]);
    f.emit({ ...initial, revision: 2, receipts: [receipt], turns: [...initial.turns,
      { requestId: receipt.requestId, conversationId: 1, prompt: 'Continue', mode: 'followUp', status: 'done', epoch: 0, entryId: 3,
        items: [{ id: 'continued', title: 'Output', content: 'Recovered answer', contentType: 'markdown' }] }] });
    expect(owner.messages.filter(message => message.sessionRequestId === receipt.requestId)).toMatchObject([{ status: 'success', content: 'Recovered answer' }]);
    expect(f.runtime.run).toHaveBeenCalledOnce(); await f.finish();
  },
);

it('accepts a late committed receipt during retry backoff without sending another command', async () => {
  vi.useFakeTimers(); const f = fixture(); await f.start();
  let complete!: (receipt: AgentSessionReceipt) => void;
  vi.mocked(f.runtime.agentControl!).mockImplementation(() => new Promise(resolve => { complete = resolve; }));
  const command = { type: 'plan' as const, requestId: 'late-confirmation', expectedVersion: 0, items: [] };
  const pending = f.controller.agentCommand(f.controller.current.id, command);
  await vi.advanceTimersByTimeAsync(30_100);
  const receipt = { requestId: command.requestId, conversationId: 1, status: 'accepted' as const };
  complete(receipt); expect(await pending).toEqual(receipt);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.runtime.agentControl).toHaveBeenCalledOnce(); expect(f.controller.current.agentCommands).toEqual([]);
  await f.finish();
});

it('bounds missing receipt retries and preserves the same command for an explicit retry', async () => {
  vi.useFakeTimers(); const f = fixture(); await f.start();
  vi.mocked(f.runtime.agentControl!).mockImplementation(() => new Promise(() => {}));
  const command = { type: 'plan' as const, requestId: 'unconfirmed', expectedVersion: 0, items: [] };
  const pending = f.controller.agentCommand(f.controller.current.id, command);
  const rejected = expect(pending).rejects.toMatchObject({ code: 'AGENT_COMMAND_TIMEOUT' });
  await vi.advanceTimersByTimeAsync(135_000); await rejected;
  expect(f.runtime.agentControl).toHaveBeenCalledTimes(4); expect(f.controller.current.agentCommands).toHaveLength(1);
  const receipt = { requestId: command.requestId, conversationId: 1, status: 'accepted' as const };
  vi.mocked(f.runtime.agentControl!).mockResolvedValueOnce(receipt);
  expect(await f.controller.agentCommand(f.controller.current.id, command)).toEqual(receipt);
  expect(f.controller.current.agentCommands).toEqual([]); await f.finish();
});

it('stops pending command recovery immediately and never resubmits after Stop', async () => {
  vi.useFakeTimers(); const f = fixture(); await f.start();
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => {
    if (command.type === 'cancel') return { requestId: command.requestId, conversationId: 1, status: 'accepted' };
    throw Object.assign(new Error('Disconnected'), { code: 'ECONNRESET' });
  });
  const pending = f.controller.send({ text: 'Waiting', params: { model: 'one' }, attachments: [] }, f.controller.current, true, 'stop-retry');
  const rejected = expect(pending).rejects.toMatchObject({ code: 'AGENT_COMMAND_CANCELLED' });
  await vi.advanceTimersByTimeAsync(1); await f.controller.stop(); await rejected;
  await vi.advanceTimersByTimeAsync(135_000);
  expect(vi.mocked(f.runtime.agentControl!).mock.calls.map(call => call[1].type)).toEqual(['submit']);
  expect(f.runtime.cancelConversation).toHaveBeenCalledWith(f.controller.project, f.controller.current.id);
  expect(f.controller.current.agentCommands).toEqual([]);
});

it('keeps an unchanged owner when recovered settings omit the model credential', async () => {
  const model = { id: 'one', name: 'User model', model: 'actual', source: 'third-party' as const,
    apiKind: 'openai-responses' as const, baseUrl: 'https://example.test/v1', apiKey: 'test-key' };
  const settings: import('steamharness').UserSettings = { agent: { permissionPolicy: 'auto', models: [model] } };
  const f = fixture(undefined, () => settings); await f.start();
  f.controller.current.agentParameters!.userSettings = JSON.parse(JSON.stringify(settings, (key, value) => key === 'apiKey' ? undefined : value));
  f.controller.configurationChanged();
  await Promise.resolve();
  expect(f.runtime.cancel).not.toHaveBeenCalled();
  expect(f.controller.current.messages[1].status).toBe('success');
  await f.finish();
});

it('queues a settings change during owner startup until the first safe snapshot', async () => {
  let settings: import('steamharness').UserSettings = { agent: { permissionPolicy: 'auto' } };
  const f = fixture(undefined, () => settings);
  await f.controller!.send({ text: 'First', params: { model: 'one' }, attachments: [] });
  const owner = f.controller!.current;
  settings = { agent: { permissionPolicy: 'workspace' } };
  f.controller!.configurationChanged();
  await f.controller!.send({ text: 'After startup', params: { model: 'one' }, attachments: [] }, owner, true, 'startup-next');
  expect(owner.queuedInputs).toMatchObject([{ id: 'startup-next', configurationPending: true }]);
  expect(f.runtime.agentControl).not.toHaveBeenCalled();
  expect(f.runtime.cancel).not.toHaveBeenCalled();
  f.emit(f.snapshot());
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  expect(vi.mocked(f.runtime.run).mock.calls[1][0].userSettings).toEqual(settings);
  f.emit({ ...f.snapshot(), ownerId: 'started', receipts: [{ requestId: 'startup-next', conversationId: 1, status: 'accepted' }] });
  await vi.waitFor(() => expect(owner.agentCommands).toEqual([]));
  expect(owner.queuedInputs).toEqual([]);
  await f.finish();
});

it('restores unfinished work with its saved user snapshot before adopting a newer setting', async () => {
  const original: import('steamharness').UserSettings = { agent: { permissionPolicy: 'auto' } };
  const latest: import('steamharness').UserSettings = { agent: { permissionPolicy: 'read-only' } };
  const f = fixture(undefined, () => original); await f.start();
  const busy: AgentSessionSnapshot = { ...f.snapshot(), revision: 2, tasks: [{ id: 42, conversationId: 1, kind: 'pi.generation', label: 'Child', status: 'running', background: true, stopping: false, blockedOn: [] }] };
  f.emit(busy);
  const saved = JSON.parse(JSON.stringify({ sessions: f.controller!.sessions, activeId: f.controller!.activeId, selectionVersion: 1 }));
  await f.finish();
  const restored = new ConversationController(f.controller!.project, f.runtime, saved, { save: f.save, changed: vi.fn(), log: vi.fn(), userSettings: () => latest });
  controllers.push(restored); restored.recover();
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  expect(vi.mocked(f.runtime.run).mock.calls[1][0].userSettings).toEqual(original);
  f.emit({ ...busy, ownerId: 'restored' });
  restored.configurationChanged();
  expect(f.runtime.cancel).not.toHaveBeenCalled();
  await restored.send({ text: 'After recovered work', params: { model: 'one' }, attachments: [] }, restored.current, true, 'after-recovery');
  expect(restored.current.queuedInputs).toMatchObject([{ id: 'after-recovery', configurationPending: true }]);
  f.emit({ ...f.snapshot(), ownerId: 'restored', revision: 3 });
  await vi.waitFor(() => expect(f.runs).toHaveLength(3));
  expect(vi.mocked(f.runtime.run).mock.calls[2][0].userSettings).toEqual(latest);
  f.emit({ ...f.snapshot(), ownerId: 'latest', receipts: [{ requestId: 'after-recovery', conversationId: 1, status: 'accepted' }] });
  await vi.waitFor(() => expect(restored.current.queuedInputs).toEqual([]));
  f.runs.at(-1)!.finish({ status: 'success' }); await restored.idle();
});

it.each(['permission', 'models'])('adopts user %s at an idle boundary while preserving active work, history and pending input IDs', async kind => {
  const model = { id: 'one', name: 'User model', model: 'actual', source: 'third-party' as const, apiKind: 'openai-responses' as const, baseUrl: 'https://example.test/v1', apiKey: 'test-original-key' };
  let settings: import('steamharness').UserSettings = { agent: { permissionPolicy: 'auto', ...(kind === 'models' ? { models: [model] } : {}) } };
  const f = fixture(undefined, () => settings); await f.start();
  const owner = f.controller!.current, originalRun = owner.activeRunId, initial = f.snapshot();
  const active: AgentSessionSnapshot = { ...initial, revision: 2, tasks: [{ id: 42, conversationId: 1, kind: 'pi.generation', label: 'Model', status: 'running', background: true, stopping: false, blockedOn: [] }] };
  f.emit(active);
  settings = kind === 'models' ? { agent: { permissionPolicy: 'auto', models: [{ ...model, apiKey: 'test-new-key' }] } } : { agent: { permissionPolicy: 'read-only' } }; f.controller!.configurationChanged();
  expect(f.runtime.cancel).not.toHaveBeenCalled();
  await f.controller!.send({ text: 'Use new permissions', params: { model: 'one' }, attachments: [] }, owner, true, 'next-permissions');
  expect(owner.queuedInputs).toMatchObject([{ id: 'next-permissions', configurationPending: true }]);
  expect(f.runtime.agentControl).not.toHaveBeenCalled();
  expect(vi.mocked(f.runtime.run).mock.calls[0][0].userSettings?.agent.permissionPolicy).toBe('auto');
  f.emit({ ...initial, revision: 3 });
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  expect(vi.mocked(f.runtime.run).mock.calls[1][0]).toMatchObject({ runId: originalRun, resumeAgent: true, userSettings: settings });
  f.emit({ ...initial, ownerId: 'new-permissions', receipts: [{ requestId: 'next-permissions', conversationId: 1, status: 'accepted' }] });
  await vi.waitFor(() => expect(owner.agentCommands).toEqual([]));
  expect(owner.messages[1].content).toBe('First answer');
  expect(owner.queuedInputs).toEqual([]);
  expect(f.runtime.deleteConversation).not.toHaveBeenCalled();
  await f.finish();
});

it('reloads configuration only at an idle boundary and retains history and queued inputs', async () => {
  let revision=0;
  const f=fixture(()=>revision);await f.start();
  const owner=f.controller!.current, originalRun=owner.activeRunId, history=owner.messages[1].content;
  const active=f.snapshot();active.turns[0].status='placed';f.emit({...active,revision:2});
  revision=1;f.controller!.configurationChanged();
  expect(f.runtime.cancel).not.toHaveBeenCalled();
  await f.controller!.send({text:'Next configuration',params:{model:'one'},attachments:[]},owner,true,'next-config');
  expect(owner.queuedInputs).toHaveLength(1);expect(f.runtime.agentControl).not.toHaveBeenCalled();
  f.emit({...f.snapshot(),revision:3});
  await vi.waitFor(()=>expect(f.runs).toHaveLength(2));
  expect(f.runtime.agentControl).not.toHaveBeenCalled();
  f.emit({...f.snapshot(),ownerId:'reloaded',receipts:[{requestId:'next-config',conversationId:1,status:'accepted'}]});
  await vi.waitFor(()=>expect(owner.agentCommands).toEqual([]));
  expect(f.runtime.run).toHaveBeenLastCalledWith(expect.objectContaining({runId:originalRun,conversationId:owner.id,configurationRunId:`${originalRun}:configuration:1`}),expect.any(Function));
  expect(owner.messages[1].content).toBe(history);expect(owner.queuedInputs).toHaveLength(0);
  expect(f.runtime.deleteConversation).not.toHaveBeenCalled();
  await f.finish();
});
it('waits for an in-flight configuration reload before accepting another input', async () => {
  let revision=0;const f=fixture(()=>revision);await f.start();
  let release!:()=>void;
  vi.mocked(f.runtime.cancel).mockImplementation(()=>{release=()=>f.runs[0].finish({status:'aborted'});});
  revision=1;f.controller!.configurationChanged();
  await vi.waitFor(()=>expect(release).toBeDefined());
  const sending=f.controller!.send({text:'After reload',params:{model:'one'},attachments:[]},f.controller!.current,true,'after-reload');
  await Promise.resolve();expect(f.runtime.agentControl).not.toHaveBeenCalled();
  release();
  await vi.waitFor(()=>expect(f.runs).toHaveLength(2));
  expect(f.runtime.agentControl).not.toHaveBeenCalled();
  f.emit({...f.snapshot(),ownerId:'reloaded',receipts:[{requestId:'after-reload',conversationId:1,status:'accepted'}]});
  await sending;
  await f.finish();
});

it('defers configuration reattachment until the next input supplies the new model', async () => {
  let revision = 0;
  const f = fixture(() => revision); await f.start();
  const owner = f.controller!.current, original = owner.messages[1], initial = f.snapshot();
  revision = 1; f.controller!.configurationChanged(); await f.controller!.idle();
  expect(f.runs).toHaveLength(1); expect(owner.activeRunId).toBeUndefined();
  expect(original).toMatchObject({ status: 'success', content: 'First answer', model: 'one' });
  const sending = f.controller!.send({ text: 'Use the replacement model', params: { model: 'two' }, attachments: [] }, owner, true, 'replacement');
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  expect(vi.mocked(f.runtime.run).mock.calls[1][0]).toMatchObject({ resumeAgent: true, runId: original.runId,
    configurationRunId: `${original.runId}:configuration:1`, args: ['--model', 'two', '--message', 'First'] });
  f.emit({ ...initial, ownerId: 'new-owner', revision: 1, receipts: [{ requestId: 'replacement', conversationId: 1, status: 'accepted' }], turns: [...initial.turns,
    { requestId: 'replacement', conversationId: 1, prompt: 'Use the replacement model', mode: 'followUp', status: 'done', epoch: 0, entryId: 3, answerId: 4,
      items: [{ id: 'replacement-answer', title: 'Output', content: 'Second answer', contentType: 'markdown', collapsed: false }] }] });
  await sending;
  expect(owner.messages.filter(message => message.role === 'assistant').map(message => [message.status, message.model, message.content]))
    .toEqual([['success', 'one', 'First answer'], ['success', 'two', 'Second answer']]);
  await f.finish();
  expect(original).toMatchObject({ status: 'success', content: 'First answer', model: 'one' });
});

it.each(['report', 'exception'])('keeps completed replies intact when model reattachment fails via %s', async failure => {
  const f = fixture(); await f.start();
  f.runs[0].finish({ status: 'success', durationMs: 123 }); await f.controller!.idle();
  const original = structuredClone(f.controller!.current.messages[1]);
  const sending = f.controller!.send({ text: 'New input', params: { model: 'two' }, attachments: [] }, f.controller!.current, true, 'failed-reconnect');
  const rejected = expect(sending).rejects.toThrow('Fixture model unavailable');
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  if (failure === 'report') f.runs[1].finish({ status: 'failed', durationMs: 1, result: { error: { message: 'Fixture model unavailable' } } });
  else f.runs[1].fail(new Error('Fixture model unavailable'));
  await rejected; await f.controller!.idle();
  expect(f.controller!.current.messages[1]).toEqual(original);
  expect(f.controller!.current.agentCommands).toEqual([]);
});

it.each(['report', 'exception'])('reports a reattached worker failure on the unfinished turn via %s', async failure => {
  const f = fixture(); await f.start(); await f.finish();
  const original = structuredClone(f.controller!.current.messages[1]), initial = f.snapshot();
  const sending = f.controller!.send({ text: 'Next', params: { model: 'two' }, attachments: [] }, f.controller!.current, true, 'unfinished');
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  f.emit({ ...initial, ownerId: 'new-owner', revision: 1, foreground: true, receipts: [{ requestId: 'unfinished', conversationId: 1, status: 'accepted' }],
    turns: [...initial.turns, { requestId: 'unfinished', conversationId: 1, prompt: 'Next', mode: 'followUp', status: 'placed', epoch: 0, entryId: 3, items: [] }] });
  await sending;
  if (failure === 'report') f.runs[1].finish({ status: 'failed', result: { error: { message: 'New model connection failed' } } });
  else f.runs[1].fail(new Error('New model connection failed'));
  await f.controller!.idle();
  expect(f.controller!.current.messages[1]).toEqual(original);
  expect(f.controller!.current.messages.at(-1)).toMatchObject({ status: 'failed', error: 'New model connection failed', model: 'two' });
});

it('bounds interrupted owner reconnects without changing a completed reply or replaying its input', async () => {
  const f = fixture(); await f.start(); await f.finish();
  const owner = f.controller!.current, original = owner.messages[1];
  const control = f.controller!.agentCommand(owner.id, { type: 'snapshot', requestId: 'bounded-reconnect' });
  const rejected = expect(control).rejects.toMatchObject({ code: 'STEAMHARNESS_WORKER_INTERRUPTED' });
  for (let count = 2; count <= 5; count++) {
    await vi.waitFor(() => expect(f.runs).toHaveLength(count));
    f.runs.at(-1)!.fail(Object.assign(new Error('Interrupted'), { code: 'STEAMHARNESS_WORKER_INTERRUPTED' }));
  }
  await rejected; await f.controller!.idle();
  expect(f.runs).toHaveLength(5);
  expect(original).toMatchObject({ status: 'success', content: 'First answer', model: 'one' });
  expect(vi.mocked(f.runtime.run).mock.calls.slice(1).every(([request]) => request.resumeAgent && request.runId === original.runId)).toBe(true);
  expect(owner.agentCommands).toHaveLength(1);
});

it('reconciles an unfinished follow-up after its project connection recovers without keeping a false failed state', async () => {
  const f = fixture(); await f.start(); await f.finish();
  const owner = f.controller.current, initial = f.snapshot(), requestId = 'recover-project-followup';
  const sending = f.controller.send({ text: 'Continue after repair', params: { model: 'one' }, attachments: [] }, owner, true, requestId);
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  const placed = { ...initial, ownerId: 'reattached', revision: 1, foreground: true,
    receipts: [{ requestId, conversationId: 1, status: 'accepted' as const }],
    turns: [...initial.turns, { requestId, conversationId: 1, prompt: 'Continue after repair', mode: 'followUp' as const, status: 'placed' as const, epoch: 0, entryId: 3, items: [] }] };
  f.emit(placed); await sending;
  f.runs[1].fail(Object.assign(new Error('Project temporarily unavailable'), { code: 'PROJECT_SERVER_SETUP_REQUIRED' }));
  await f.controller.idle();
  const answer = owner.messages.find(message => message.sessionRequestId === requestId)!;
  expect(answer).toMatchObject({ status: 'running', recovering: true });
  f.controller.recover(); await vi.waitFor(() => expect(f.runs).toHaveLength(3));
  f.emit({ ...placed, ownerId: 'recovered', revision: 1, foreground: false,
    turns: placed.turns.map(turn => turn.requestId === requestId ? { ...turn, status: 'done', items: [{ id: 'repaired', title: 'Output', content: 'Recovered', contentType: 'markdown' }] } : turn) });
  expect(answer).toMatchObject({ status: 'success', content: 'Recovered', recovering: false });
  expect(owner.messages.filter(message => message.sessionRequestId === requestId)).toHaveLength(1);
  await f.finish();
});

it('allows retrying an interrupted follow-up after the reattached worker exhausts its recovery attempts', async () => {
  const f = fixture(); await f.start(); await f.finish();
  const owner = f.controller!.current, initial = f.snapshot();
  const sending = f.controller!.send({ text: 'Next', params: { model: 'two' }, attachments: [] }, owner, true, 'retry-followup');
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  f.emit({ ...initial, ownerId: 'new-owner', revision: 1, foreground: true, receipts: [{ requestId: 'retry-followup', conversationId: 1, status: 'accepted' }],
    turns: [...initial.turns, { requestId: 'retry-followup', conversationId: 1, prompt: 'Next', mode: 'followUp', status: 'placed', epoch: 0, entryId: 3, items: [] }] });
  await sending;
  for (let count = 2; count <= 5; count++) {
    await vi.waitFor(() => expect(f.runs).toHaveLength(count));
    f.runs.at(-1)!.fail(Object.assign(new Error('Interrupted'), { code: 'STEAMHARNESS_WORKER_INTERRUPTED' }));
  }
  await f.controller!.idle();
  const answer = owner.messages.at(-1)!;
  expect(answer).toMatchObject({ status: 'failed', recovering: true });
  await f.controller!.retry(answer.id!);
  await vi.waitFor(() => expect(f.runs).toHaveLength(6));
  expect(owner.messages[1].recoveryAttempts).toBe(0);
  expect(owner.messages[1]).toMatchObject({ status: 'success', content: 'First answer' });
  expect(vi.mocked(f.runtime.run).mock.calls[5][0]).toMatchObject({ resumeAgent: true, runId: owner.messages[1].runId });
  await f.finish();
});

it.each([
  'The selected AI model is no longer configured. Select a model again.',
  'Add a model in Project configurations before running the Agent.',
  'This system AI model is unavailable. Check your subscription in Project configurations.',
])('repairs a completed reply previously overwritten by configuration startup error: %s', async error => {
  const f = fixture(); await f.start(); await f.finish();
  const saved = structuredClone({ sessions: f.controller!.sessions, activeId: f.controller!.activeId });
  Object.assign(saved.sessions[0].messages[1], { status: 'failed', error, report: { status: 'failed', result: { error: { message: error } } }, durationMs: 1 });
  const restored = new ConversationController(f.controller!.project, f.runtime, saved, { save: f.save, changed: vi.fn(), log: vi.fn() });
  controllers.push(restored);
  expect(restored.current.messages[1]).toMatchObject({ status: 'success', content: 'First answer', model: 'one' });
  expect(restored.current.messages[1].error).toBeUndefined(); expect(restored.current.messages[1].report).toBeUndefined();
  restored.recover(); expect(f.runtime.run).toHaveBeenCalledOnce();
});

it('holds durable user messages in the host after failure; only a successful user turn releases them', async () => {
  const f = fixture(); await f.start(); const initial = f.snapshot(), owner = f.controller.current;
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted' }));
  await f.controller.send({ text: 'Second', params: { model: 'one' }, attachments: [] }, owner, true, 'second');
  const second: AgentSessionTurn = { requestId: 'second', conversationId: 1, prompt: 'Second', mode: 'followUp', status: 'placed', epoch: 0, entryId: 3, items: [] };
  f.emit({ ...initial, revision: 2, foreground: true, turns: [...initial.turns, second] });
  await f.controller.send({ text: 'Queued third', params: { model: 'one' }, attachments: [] }, owner, true, 'third');
  expect(owner.queuedInputs).toMatchObject([{ id: 'third', hostQueued: true }]);
  expect(f.runtime.agentControl).toHaveBeenCalledTimes(1);
  const failed = { ...second, status: 'unanswered' as const, reason: 'model_error', detail: 'Connection failed' };
  f.emit({ ...initial, revision: 3, turns: [...initial.turns, failed] });
  expect(owner.queuePaused).toBe(true);
  const report: AgentSessionTurn = { requestId: 'background-result', conversationId: 1, prompt: 'Background done', mode: 'report', status: 'done', epoch: 0, entryId: 4, answerId: 5, items: [] };
  f.emit({ ...initial, revision: 4, turns: [...initial.turns, failed, report] });
  await Promise.resolve(); expect(f.runtime.agentControl).toHaveBeenCalledTimes(1); expect(owner.queuePaused).toBe(true);
  await f.controller.send({ text: 'New user request', params: { model: 'one' }, attachments: [] }, owner, true, 'fourth');
  expect(f.runtime.agentControl).toHaveBeenCalledTimes(2);
  const fourth: AgentSessionTurn = { requestId: 'fourth', conversationId: 1, prompt: 'New user request', mode: 'followUp', status: 'done', epoch: 0, entryId: 6, answerId: 7, items: [] };
  f.emit({ ...initial, revision: 5, turns: [...initial.turns, failed, report, fourth] });
  await vi.waitFor(() => expect(f.runtime.agentControl).toHaveBeenCalledTimes(3));
  expect(vi.mocked(f.runtime.agentControl!).mock.calls[2][1]).toMatchObject({ type: 'submit', requestId: 'third' });
  await f.finish();
});

it.each([false, true])('sends explicit input after failure while old background reports are still queued (hidden=%s)', async hidden => {
  const f = fixture(); await f.start(); const owner = f.controller.current, initial = f.snapshot();
  const failed = { ...initial.turns[0], status: 'unanswered' as const, reason: 'model_error', detail: 'Service temporarily unavailable' };
  const reports: AgentSessionTurn[] = Array.from({ length: 7 }, (_, index) => ({ requestId: `progress:${index}`, conversationId: 1,
    prompt: 'Saved background result', mode: hidden ? 'steer' : 'report', ...(hidden ? { hiddenInput: true } : {}), status: 'queued', epoch: 0, items: [] }));
  owner.queuedInputs = [{ id: 'older-user-input', text: 'Wait for my previous request to succeed', params: { model: 'one' }, attachments: [], createdAt: 1, hostQueued: true }];
  f.emit({ ...initial, revision: 2, turns: [failed, ...reports] });
  expect(f.controller.running).toBe(false); expect(owner.queuePaused).toBe(true);
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted' }));
  await f.controller.send({ text: 'Continue', params: { model: 'one' }, attachments: [] }, owner, true, 'continue-after-failure');
  expect(f.runtime.agentControl).toHaveBeenCalledExactlyOnceWith(owner.activeRunId,
    expect.objectContaining({ type: 'submit', requestId: 'continue-after-failure', prompt: 'Continue' }), owner.id, []);
  expect(owner.queuedInputs?.map(input => input.id)).toEqual(['older-user-input']);
  expect(owner.queuePaused).toBe(true);
  await f.finish();
});

it('does not recover an idle failed owner just because background notifications remain queued', async () => {
  const f = fixture(); await f.start(); const initial = f.snapshot();
  f.emit({ ...initial, revision: 2, turns: [{ ...initial.turns[0], status: 'unanswered', reason: 'model_error' },
    { requestId: 'report:old', conversationId: 1, prompt: 'Saved result', mode: 'report', status: 'queued', epoch: 0, items: [] }] });
  f.runs[0].finish({ status: 'failed' }); await f.controller.idle();
  f.controller.recover();
  expect(f.controller.hasRuns).toBe(false);
  expect(f.runtime.run).toHaveBeenCalledOnce();
  expect(f.controller.running).toBe(false); expect(f.controller.current.queuePaused).toBe(true);
});

it('applies new configuration to explicit continuation with only queued reports remaining', async () => {
  let revision = 0;
  const f = fixture(() => revision); await f.start(); const owner = f.controller.current, initial = f.snapshot();
  const failed: AgentSessionTurn = { ...initial.turns[0], status: 'unanswered', reason: 'model_error' };
  f.emit({ ...initial, revision: 2, turns: [failed,
    { requestId: 'progress:old', conversationId: 1, prompt: 'Saved result', mode: 'report', status: 'queued', epoch: 0, items: [] }] });
  revision = 1;
  const sending = f.controller.send({ text: 'Continue', params: { model: 'one' }, attachments: [] }, owner, true, 'continue-new-config');
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  f.emit({ ...initial, ownerId: 'new-owner', turns: [failed], receipts: [{ requestId: 'continue-new-config', conversationId: 1, status: 'accepted' }] });
  await sending;
  expect(owner.queuedInputs).toEqual([]); expect(owner.queuePaused).toBe(true);
  expect(vi.mocked(f.runtime.run).mock.calls[1][0]).toMatchObject({ resumeAgent: true, agentCommands: [expect.objectContaining({ command: expect.objectContaining({ type: 'submit', requestId: 'continue-new-config' }) })] });
  await f.finish();
});

it('runs an already held Continue message when only background reports remain pending', async () => {
  const f = fixture(); await f.start(); const owner = f.controller.current, initial = f.snapshot();
  f.emit({ ...initial, revision: 2, turns: [{ ...initial.turns[0], status: 'unanswered', reason: 'model_error' },
    { requestId: 'progress:old', conversationId: 1, prompt: 'Saved result', mode: 'report', status: 'queued', epoch: 0, items: [] }] });
  owner.queuedInputs = [{ id: 'held-continue', requestId: 'held-continue', text: 'Continue', params: { model: 'one' }, attachments: [], createdAt: 1, hostQueued: true }];
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted' }));
  await f.controller.runQueued();
  await vi.waitFor(() => expect(f.runtime.agentControl).toHaveBeenCalledExactlyOnceWith(owner.activeRunId,
    expect.objectContaining({ type: 'submit', requestId: 'held-continue', prompt: 'Continue' }), owner.id, []));
  expect(owner.queuedInputs).toEqual([]);
  await f.finish();
});

it.each([
  { foreground: true, status: 'queued' },
  { foreground: false, status: 'placed' },
] as const)('retains normal queueing while a background continuation is actually active ($foreground/$status)', async ({ foreground, status }) => {
  const f = fixture(); await f.start(); const owner = f.controller.current, initial = f.snapshot();
  f.emit({ ...initial, revision: 2, foreground, turns: [...initial.turns,
    { requestId: 'notice:active', conversationId: 1, prompt: 'Background continuation', mode: 'steer', hiddenInput: true, status, epoch: 0, items: [] }] });
  await f.controller.send({ text: 'Next input', params: { model: 'one' }, attachments: [] }, owner, true, 'next');
  expect(f.runtime.agentControl).not.toHaveBeenCalled();
  expect(owner.queuedInputs).toMatchObject([{ requestId: 'next', hostQueued: true }]);
  owner.queuedInputs = [];
  await f.finish();
});

it('reopening an unfinished managed execution tree pauses it and its user queue until explicit input', async () => {
  const f = fixture(); await f.start(); const initial = f.snapshot(), owner = f.controller.current;
  f.emit({ ...initial, revision: 2, tasks: [{ id: 42, kind: 'project.delegation', conversationId: 1, status: 'running', label: 'Video', background: true, stopping: false, blockedOn: [],
    agent: { taskId: 42, workId: 'video', agentId: 'researcher', label: 'Video', status: 'running', attempt: 1 } }] });
  owner.queuedInputs = [{ id: 'queued-after-exit', text: 'Wait for success', params: { model: 'one' }, attachments: [], createdAt: 1, hostQueued: true }];
  const saved = JSON.parse(JSON.stringify({ sessions: f.controller.sessions, activeId: owner.id, selectionVersion: 1 }));
  owner.queuePaused = true; // The old host exits without draining its saved queue.
  await f.finish();
  const restored = new ConversationController(f.controller.project, f.runtime, saved, { save: f.save, changed: vi.fn(), log: vi.fn() }); controllers.push(restored);
  expect(restored.current.agentInterrupted).toBe(true); expect(restored.current.queuePaused).toBe(true);
  restored.recover(); expect(f.runtime.run).toHaveBeenCalledTimes(1);
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted' }));
  const sending = restored.send({ text: 'Another request', params: { model: 'one' }, attachments: [] }, restored.current, true, 'explicit');
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  expect(vi.mocked(f.runtime.run).mock.calls[1][0]).toMatchObject({ resumeAgent: true, interruptAgent: true });
  f.emit({ ...initial, ownerId: 'new-owner', receipts: [{ requestId: 'interrupt:explicit', conversationId: 1, status: 'accepted' }] });
  await sending;
  expect(restored.current.agentInterrupted).toBeUndefined();
  expect(restored.current.queuedInputs).toMatchObject([{ id: 'queued-after-exit', hostQueued: true }]);
  expect(vi.mocked(f.runtime.agentControl!).mock.calls.at(-1)![1]).toMatchObject({ requestId: 'explicit', type: 'submit' });
  f.runs.at(-1)!.finish({ status: 'success' }); await restored.idle();
});

it('edits, removes and immediately sends host-held messages without stopping the batch', async () => {
  const f = fixture(); await f.start(); const initial = f.snapshot(), owner = f.controller.current;
  f.emit({ ...initial, foreground: true, revision: 2 });
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted' }));
  await f.controller.send({ text: 'Queued', params: { model: 'one' }, attachments: [] }, owner, true, 'queued');
  await f.controller.editQueued('queued');
  await f.controller.send({ text: 'Edited', params: { model: 'one' }, attachments: [] }, owner, false, 'edit-request');
  expect(owner.queuedInputs).toMatchObject([{ id: 'queued', text: 'Edited', hostQueued: true }]);
  await f.controller.send({ text: 'Remove', params: { model: 'one' }, attachments: [] }, owner, true, 'remove');
  await f.controller.removeQueued('remove');
  expect(owner.queuedInputs).toHaveLength(1); expect(f.runtime.agentControl).not.toHaveBeenCalled();
  await f.controller.promoteQueued('queued');
  expect(owner.queuedInputs).toHaveLength(0);
  expect(f.runtime.agentControl).toHaveBeenCalledExactlyOnceWith(owner.activeRunId, expect.objectContaining({ type: 'submit', mode: 'reject', prompt: 'Edited' }), owner.id, []);
  expect(f.runtime.cancel).not.toHaveBeenCalled();
  await f.finish();
});

const selected = { id: 'one', name: 'Selected', source: 'system' as const, credentialId: 'account', model: 'actual-one' };
const other = { id: 'two', name: 'Other', source: 'system' as const, credentialId: 'another', model: 'actual-two' };

function withBackgroundChild(initial: AgentSessionSnapshot, foreground: boolean): AgentSessionSnapshot {
  const task = { id: 42, kind: 'pi.generation', conversationId: 1, label: 'Reply', status: 'running', background: false, stopping: false, blockedOn: [] };
  const root = { ...initial.turns[0], status: foreground ? 'placed' as const : 'unanswered' as const, answerId: undefined, reason: foreground ? undefined : 'aborted' };
  return { ...initial, revision: 2, foreground, backgroundCount: 1,
    conversations: [...initial.conversations, { id: 2, parentId: 1, title: 'Research', background: true }],
    tasks: [...(foreground ? [task] : []), { ...task, id: 43, kind: 'project.delegation', background: true }, { ...task, id: 44, conversationId: 2 }],
    turns: [root, { requestId: 'child', conversationId: 2, prompt: 'Research', mode: 'reject', status: 'placed', epoch: 0, items: [] }] };
}

it.each(['promote', 'retry', 'send'] as const)('accepts %s on the same parent model while a delegated child runs across a catalog reorder', async action => {
  let settings: import('steamharness').UserSettings = { agent: { permissionPolicy: 'auto', models: [other, selected] } };
  const f = fixture(undefined, () => settings);
  f.controller.project.fields[0].userSetting = { key: 'agent.model', mode: 'default' };
  await f.start('placed', true);
  const owner = f.controller.current, initial = f.snapshot(), worker = owner.activeRunId;
  const background = withBackgroundChild(initial, false);
  f.emit(action === 'promote' ? withBackgroundChild(initial, true) : background);
  settings = { agent: { ...settings.agent, models: [selected, other] } };
  f.controller.configurationChanged();
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => {
    if (command.type === 'cancel') f.emit({ ...background, revision: 3 });
    return { requestId: command.requestId, conversationId: 1, status: 'accepted' };
  });
  const input = { text: 'Prioritize this', params: { model: 'one' }, attachments: [], allowBotCredentialInput: true as const };
  if (action === 'retry') owner.queuedInputs = [{ ...input, id: 'queued', requestId: 'insert', createdAt: 1, hostQueued: true, configurationPending: true }];
  else await f.controller.send(input, owner, true, 'insert');
  if (action !== 'send') await f.controller.promoteQueued('insert', owner, 'queue-click');
  const commands = vi.mocked(f.runtime.agentControl!).mock.calls.map(([, command]) => command);
  expect(commands).toEqual([
    ...(action === 'promote' ? [expect.objectContaining({ type: 'cancel', scope: 'task', taskId: 42 })] : []),
    expect.objectContaining({ type: 'submit', targetId: 1, requestId: 'insert', prompt: input.text, mode: action === 'send' ? 'followUp' : 'reject' }),
  ]);
  expect(owner.activeRunId).toBe(worker);
  expect(owner.agent?.tasks).toEqual(background.tasks);
  expect(owner.agentParameters!.userSettings!.agent.models![0].id).toBe('two');
  expect(owner.queuedInputs).toEqual([]);
  expect(owner.agentInputs?.insert.configurationPending).toBeUndefined();
  expect(f.runtime.cancel).not.toHaveBeenCalled();
  await f.finish();
});

it.each(['catalog', 'permissions'] as const)('drains a parent follow-up at the correct boundary after a %s change', async kind => {
  let settings: import('steamharness').UserSettings = { agent: { permissionPolicy: 'auto', models: [other, selected] } };
  const f = fixture(undefined, () => settings);
  f.controller.project.fields[0].userSetting = { key: 'agent.model', mode: 'default' };
  await f.start('placed');
  const owner = f.controller.current, initial = f.snapshot();
  f.emit(withBackgroundChild(initial, true));
  settings = { agent: { permissionPolicy: kind === 'permissions' ? 'read-only' : 'auto', models: [selected, other] } };
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted' }));
  await f.controller.send({ text: 'Continue', params: { model: 'one' }, attachments: [] }, owner, true, 'next');
  const background = withBackgroundChild(initial, false);
  f.emit({ ...background, revision: 3, turns: [...initial.turns, background.turns[1]] });
  if (kind === 'catalog') {
    await vi.waitFor(() => expect(f.runtime.agentControl).toHaveBeenCalledExactlyOnceWith(owner.activeRunId,
      expect.objectContaining({ type: 'submit', requestId: 'next', mode: 'followUp' }), owner.id, []));
    expect(f.runtime.cancel).not.toHaveBeenCalled();
  } else {
    await new Promise(resolve => setImmediate(resolve));
    expect(owner.queuedInputs).toMatchObject([{ requestId: 'next', configurationPending: true }]);
    expect(f.runtime.agentControl).not.toHaveBeenCalled();
    expect(f.runtime.cancel).not.toHaveBeenCalled();
    f.emit({ ...initial, revision: 4 });
    await vi.waitFor(() => expect(f.runs).toHaveLength(2));
    expect(vi.mocked(f.runtime.run).mock.calls[1][0]).toMatchObject({ userSettings: settings,
      agentCommands: [{ command: { type: 'submit', requestId: 'next' } }] });
    f.emit({ ...initial, ownerId: 'reloaded', receipts: [{ requestId: 'next', conversationId: 1, status: 'accepted' }] });
  }
  expect(owner.queuedInputs).toEqual([]);
  await f.finish();
});

it.each(['permissions', 'model', 'selection', 'default', 'credential', 'revision'] as const)('checks a real %s change before stopping the parent for a queued message', async kind => {
  let revision = 0;
  let settings: import('steamharness').UserSettings = { agent: { permissionPolicy: 'auto', models: [selected, other] } };
  const f = fixture(() => revision, () => settings);
  f.controller.project.fields[0].userSetting = { key: 'agent.model', mode: 'default' };
  const params: Record<string, string> = kind === 'default' ? {} : { model: 'one' };
  await f.controller.send({ text: 'First', params, attachments: [], allowBotCredentialInput: true });
  await vi.waitFor(() => expect(f.runs).toHaveLength(1));
  const owner = f.controller.current, initial = f.snapshot();
  f.emit(withBackgroundChild(initial, true));
  if (kind === 'permissions') settings = { agent: { ...settings.agent, permissionPolicy: 'read-only' } };
  if (kind === 'model') settings = { agent: { ...settings.agent, models: [{ ...selected, credentialId: 'changed' }, other] } };
  if (kind === 'default') settings = { agent: { ...settings.agent, models: [other, selected] } };
  if (kind === 'revision') revision++;
  await f.controller.send({ text: 'Next', params: kind === 'selection' ? { model: 'two' } : params,
    attachments: [], allowBotCredentialInput: kind === 'credential' ? undefined : true }, owner, true, 'next');
  await expect(f.controller.promoteQueued('next', owner, 'click')).rejects.toThrow(/active tasks|活动任务/);
  expect(f.runtime.agentControl).not.toHaveBeenCalled();
  expect(f.runtime.cancel).not.toHaveBeenCalled();
  expect(owner.queuedInputs?.map(item => item.id)).toEqual(['next']);
  expect(owner.agent?.foreground).toBe(true);
  owner.queuedInputs = [];
  await f.finish();
});

it.each([false, true])('cancels only the active generation before sending the promoted input (already admitted=%s)', async admitted => {
  const f = fixture(); await f.start('placed'); const owner = f.controller.current, initial = f.snapshot();
  const task = { id: 42, kind: 'pi.generation', conversationId: 1, label: 'Reply', status: 'running', background: false, stopping: false, blockedOn: [] };
  const background = { ...task, id: 43, kind: 'project.delegation', background: true };
  const input = { id: 'promoted', requestId: 'promoted', text: 'Handle this next', params: { model: 'one' }, attachments: [], createdAt: 1 };
  const remaining = { ...input, id: 'remaining', requestId: 'remaining', text: 'Still queued', hostQueued: true };
  owner.agentInputs = { promoted: input };
  owner.queuedInputs = admitted ? [remaining] : [remaining, { ...input, hostQueued: true }];
  const current: AgentSessionTurn = { ...initial.turns[0], status: 'placed', answerId: undefined };
  const queued: AgentSessionTurn[] = admitted ? [{ requestId: input.id, conversationId: 1, prompt: input.text, mode: 'followUp', status: 'queued', epoch: 0, items: [] }] : [];
  f.emit({ ...initial, revision: 2, foreground: true, tasks: [task, background], turns: [current, ...queued] });
  let allowStop!: () => void;
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => {
    if (command.type === 'cancel') {
      await new Promise<void>(resolve => { allowStop = resolve; });
      f.emit({ ...initial, revision: 3, tasks: [background], turns: [{ ...current, status: 'unanswered', reason: 'aborted' }, ...queued] });
    }
    return { requestId: command.requestId, conversationId: 1, status: 'accepted' };
  });
  const promotion = Promise.all([f.controller.promoteQueued(input.id, owner, 'queue-click'),
    f.controller.promoteQueued(input.id, owner, 'second-click')]);
  try {
    await vi.waitFor(() => expect(f.runtime.agentControl).toHaveBeenCalledOnce());
    expect(f.runtime.agentControl).toHaveBeenNthCalledWith(1, owner.activeRunId,
      expect.objectContaining({ type: 'cancel', scope: 'task', taskId: task.id, targetId: 1 }), owner.id, undefined);
    allowStop(); await promotion;
    const promoted = admitted ? { type: 'promote', inputId: input.id } : { type: 'submit', requestId: input.id, mode: 'reject', prompt: input.text };
    expect(vi.mocked(f.runtime.agentControl!).mock.calls.map(([, command]) => command)).toEqual([
      expect.objectContaining({ type: 'cancel', scope: 'task', taskId: 42 }), expect.objectContaining(promoted),
    ]);
    expect(f.runtime.cancel).not.toHaveBeenCalled();
    expect(owner.agent?.tasks).toEqual([background]);
    expect(owner.messages[1]).toMatchObject({ status: 'aborted', error: 'Stopped' });
    expect(owner.queuedInputs).toContainEqual(remaining);
  } finally { allowStop?.(); await f.finish(); }
});

it.each(['removeQueued', 'promoteQueued'] as const)('uses the admitted request identity for %s after a queue edit', async method => {
  const f = fixture(); await f.start(); const initial = f.snapshot(), owner = f.controller.current;
  owner.agentInputs = { edited: { id: 'original-row', requestId: 'edited', text: 'Edited input', params: { model: 'one' }, attachments: [], createdAt: 1 } };
  f.emit({ ...initial, revision: 2, turns: [...initial.turns,
    { requestId: 'edited', conversationId: 1, prompt: 'Edited input', mode: 'followUp', status: 'queued', epoch: 0, items: [] }] });
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted' }));
  await f.controller[method]('original-row', owner, 'queue-action');
  expect(f.runtime.agentControl).toHaveBeenCalledExactlyOnceWith(owner.activeRunId,
    expect.objectContaining({ type: method === 'removeQueued' ? 'withdraw' : 'promote', inputId: 'edited' }), owner.id, undefined);
  await f.finish();
});

it.each(['removeQueued', 'promoteQueued'] as const)('handles legacy and configuration-held inputs locally for %s after stopping', async method => {
  const f = fixture(); await f.start(); const owner = f.controller.current;
  owner.queuePaused = true;
  owner.queuedInputs = [{ id: 'legacy', text: 'Keep input', params: { model: 'one' }, attachments: [], createdAt: 1 },
    { id: 'configuration', text: 'Configured input', params: { model: 'one' }, attachments: [], createdAt: 2, configurationPending: true }];
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => {
    if (command.type === 'promote' || command.type === 'withdraw') throw new Error('The queued input does not exist.');
    return { requestId: command.requestId, conversationId: 1, status: 'accepted' };
  });
  for (const id of ['legacy', 'configuration']) await f.controller[method](id, owner);
  expect(owner.queuedInputs).toEqual([]);
  if (method === 'promoteQueued') {
    expect(f.runtime.agentControl).toHaveBeenCalledTimes(2);
    expect(vi.mocked(f.runtime.agentControl!).mock.calls.every(([, command]) => command.type === 'submit' && command.mode === 'reject')).toBe(true);
  } else expect(f.runtime.agentControl).not.toHaveBeenCalled();
  expect(owner.queuePaused).toBe(true);
  await f.finish();
});

it('sends new input after stopping even when old presentation metadata has no admitted turn', async () => {
  const f = fixture(); await f.start(); const owner = f.controller.current;
  owner.queuePaused = true;
  owner.agentInputs = { stale: { id: 'stale', text: 'Interrupted admission', params: { model: 'one' }, attachments: [], createdAt: 1 } };
  owner.queuedInputs = [{ id: 'waiting', text: 'Wait for success', params: { model: 'one' }, attachments: [], createdAt: 1, hostQueued: true }];
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted' }));
  await f.controller.send({ text: 'New request', params: { model: 'one' }, attachments: [] }, owner, true, 'new-request');
  expect(f.runtime.agentControl).toHaveBeenCalledExactlyOnceWith(owner.activeRunId,
    expect.objectContaining({ type: 'submit', requestId: 'new-request', prompt: 'New request' }), owner.id, []);
  expect(owner.queuedInputs?.map(input => input.id)).toEqual(['waiting']);
  expect(owner.queuePaused).toBe(true);
  await f.finish();
});

it('reports the actual failure when Send now catches an automatic dispatch in flight', async () => {
  const f = fixture(); await f.start('placed'); const entry = f.controller.current;
  let reject!: (error: Error) => void;
  vi.mocked(f.runtime.agentControl!).mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
  await f.controller.send({ text: 'Next', params: { model: 'one' }, attachments: [] }, entry, true, 'next');
  f.emit({ ...f.snapshot(), revision: 2 });
  await vi.waitFor(() => expect(f.runtime.agentControl).toHaveBeenCalledOnce());
  const promotion = f.controller.promoteQueued('next', entry, 'click');
  const result = expect(promotion).rejects.toThrow('Admission failed');
  reject(new Error('Admission failed'));
  await result;
  await vi.waitFor(() => expect(entry.queuePaused).toBe(true));
  expect(entry.queuedInputs?.map(input => input.id)).toEqual(['next']);
  expect(f.runtime.agentControl).toHaveBeenCalledOnce();
  await f.finish();
});

it('does not park or reconfigure an acknowledged input before its first turn snapshot', async () => {
  let revision = 0;
  const f = fixture(() => revision); await f.start(); const entry = f.controller.current;
  f.runtime.suspend = vi.fn();
  vi.mocked(f.runtime.agentControl!).mockResolvedValue({ requestId: 'next', conversationId: 1, status: 'accepted', submissionId: 4 });
  await f.controller.send({ text: 'Next', params: { model: 'one' }, attachments: [] }, entry, true, 'next');
  expect(f.controller.reloadBusy).toBe(true);
  expect(f.controller.parkIdleAgent(entry.id)).toBeUndefined();
  revision++; f.controller.configurationChanged(); await Promise.resolve();
  expect(f.runtime.cancel).not.toHaveBeenCalled(); expect(f.runtime.suspend).not.toHaveBeenCalled();
  const initial = f.snapshot();
  f.emit({ ...initial, revision: 2, turns: [...initial.turns, { requestId: 'next', prompt: 'Next', conversationId: 1,
    status: 'done', mode: 'followUp', epoch: 0, entryId: 3, answerId: 4, items: [] }] });
  await vi.waitFor(() => expect(f.runtime.cancel).toHaveBeenCalledOnce());
  await f.controller.idle();
});

it('does not deliver a promoted input when Stop arrives during the command checkpoint', async () => {
  const f = fixture(); await f.start(); const entry = f.controller.current;
  entry.queuePaused = true;
  entry.queuedInputs = [{ id: 'next', text: 'Next', params: { model: 'one' }, attachments: [], createdAt: 1, hostQueued: true }];
  let release!: () => void;
  f.save.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  vi.mocked(f.runtime.agentControl!).mockResolvedValue({ requestId: 'next', conversationId: 1, status: 'accepted', submissionId: 4 });
  const promotion = f.controller.promoteQueued('next', entry, 'click');
  await vi.waitFor(() => expect(entry.agentCommands?.[0].command.type).toBe('submit'));
  const result = expect(promotion).rejects.toMatchObject({ code: 'AGENT_COMMAND_CANCELLED' });
  const stop = f.controller.stop(entry);
  release(); await Promise.all([stop, result]);
  expect(f.runtime.agentControl).not.toHaveBeenCalled(); expect(f.runtime.run).toHaveBeenCalledOnce();
  expect(entry.queuedInputs?.map(input => input.id)).toEqual(['next']);
  expect(entry.agentCommands).toEqual([]);
});

it('continues after a queued compaction replaces the initial worker to change model', async () => {
  const f = fixture(); await f.start('placed');
  const owner = f.controller.current, initial = f.snapshot();
  const control = vi.mocked(f.runtime.agentControl!);
  control.mockResolvedValue({ requestId: 'after', conversationId: 1, status: 'accepted', submissionId: 9 });
  for (const [text, id] of [['/compact', 'compact'], ['Continue', 'after']]) {
    await f.controller.send({ text, params: { model: 'two' }, attachments: [] }, owner, true, id);
  }
  f.emit({ ...initial, revision: 2 });
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  expect(vi.mocked(f.runtime.run).mock.calls[1][0]).toMatchObject({
    args: ['--model', 'two', '--message', 'First'], agentCommands: [{ command: { type: 'compact', requestId: 'compact' } }],
  });
  const receipt = { requestId: 'compact', conversationId: 1, status: 'accepted' as const, taskId: 7 };
  const task = { id: 7, conversationId: 1, kind: 'pi.compaction', label: 'pi.compaction', status: 'running', background: true, stopping: false, blockedOn: [] };
  f.emit({ ...initial, revision: 3, receipts: [receipt], tasks: [task] });
  expect(control).not.toHaveBeenCalled();
  f.emit({ ...initial, revision: 4, receipts: [receipt], history: [{ ...task, status: 'completed' }] });
  await vi.waitFor(() => expect(control).toHaveBeenCalledOnce());
  expect(control.mock.calls[0][1]).toMatchObject({ type: 'submit', prompt: 'Continue' });
  expect(owner.queuedInputs).toEqual([]);
  await f.finish();
});

it('keeps a queued model change waiting until background work can release the owner', async () => {
  const f = fixture(); await f.start('placed');
  const owner = f.controller.current, initial = f.snapshot();
  await f.controller.send({ text: 'Next', params: { model: 'two' }, attachments: [] }, owner, true, 'next');
  f.emit({ ...initial, revision: 2, tasks: [
    { id: 4, conversationId: 1, kind: 'project.delegation', label: 'Child', status: 'running', background: true, stopping: false, blockedOn: [] },
  ] });
  await new Promise(resolve => setImmediate(resolve));
  expect(owner.queuedInputs?.map(input => input.text)).toEqual(['Next']);
  expect(owner.queuePaused).not.toBe(true);
  expect(f.runtime.cancel).not.toHaveBeenCalled();
  f.emit({ ...initial, revision: 3 });
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  expect(vi.mocked(f.runtime.run).mock.calls[1][0].agentCommands?.[0].command).toMatchObject({ type: 'submit', requestId: 'next' });
  f.emit({ ...initial, revision: 4, receipts: [{ requestId: 'next', conversationId: 1, status: 'accepted', submissionId: 8 }] });
  await f.finish();
});

it.each(['slash', 'trace'])('waits for queued %s compaction to finish even if the receipt precedes its live task', async source => {
  const f = fixture(); await f.start('placed');
  const owner = f.controller.current, initial = f.snapshot();
  const control = vi.mocked(f.runtime.agentControl!);
  const receipt = { requestId: 'compact', conversationId: 1, status: 'accepted' as const, taskId: 7 };
  const task = { id: 7, conversationId: 1, kind: 'pi.compaction', label: 'pi.compaction', status: 'running', background: true, stopping: false, blockedOn: [] };
  control.mockImplementation(async (_run, command) => command.type === 'compact' ? receipt
    : { requestId: command.requestId, conversationId: 1, status: 'accepted', submissionId: 11 });
  const submit = (text: string, id: string) => f.controller.send({ text, params: { model: 'one' }, attachments: [] }, owner, true, id);
  if (source === 'trace') {
    await f.controller.agentCommand(owner.id, { type: 'compact', requestId: 'compact', targetId: 1, instructions: 'Keep decisions' });
  } else await submit('/compact', 'compact');
  await submit('Follow-up', 'after');
  expect(owner.queuedInputs?.map(item => item.text)).toEqual(['/compact', 'Follow-up']);
  await expect(f.controller.promoteQueued('compact', owner)).rejects.toThrow();
  expect(control).not.toHaveBeenCalled();
  // Wait for the last background job without blocking ordinary independent turns.
  f.emit({ ...initial, revision: 2, tasks: [{ ...task, id: 6, kind: 'project.delegation' }] });
  await new Promise(resolve => setImmediate(resolve));
  expect(control).not.toHaveBeenCalled();
  f.emit({ ...initial, revision: 3 });
  await vi.waitFor(() => expect(control).toHaveBeenCalledOnce());
  expect(control.mock.calls[0][1]).toMatchObject({ type: 'compact', requestId: 'compact', ...(source === 'trace' && { instructions: 'Keep decisions' }) });
  await submit('Later', 'later');
  f.emit({ ...initial, revision: 4, receipts: [receipt], tasks: [task] });
  await expect(f.controller.promoteQueued('after', owner)).rejects.toThrow();
  expect(control).toHaveBeenCalledOnce();
  expect(owner.queuedInputs?.map(item => item.text)).toEqual(['Follow-up', 'Later']);
  f.emit({ ...initial, revision: 5, receipts: [receipt], history: [{ ...task, status: 'completed' }] });
  await vi.waitFor(() => expect(control).toHaveBeenCalledTimes(2));
  expect(control.mock.calls[1][1]).toMatchObject({ type: 'submit', prompt: 'Follow-up' });
  expect(owner.queuedInputs?.map(item => item.text)).toEqual(['Later']);
  await f.finish();
});

it('retries a queued summary with the original identity after confirmation timeouts', async () => {
  vi.useFakeTimers();
  const f = fixture(); await f.start('placed');
  const owner = f.controller.current, control = vi.mocked(f.runtime.agentControl!);
  control.mockImplementation(() => new Promise(() => {}));
  await f.controller.send({ text: '/compact', params: { model: 'one' }, attachments: [] }, owner, true, 'summary');
  f.emit({ ...f.snapshot(), revision: 2 });
  await vi.advanceTimersByTimeAsync(135_000);
  expect(owner.queuePaused).toBe(true);
  expect(owner.queuedInputs?.map(row => row.id)).toEqual(['summary']);
  expect(control).toHaveBeenCalledTimes(4);
  const receipt = { requestId: 'summary', conversationId: 1, status: 'accepted' as const, taskId: 13 };
  control.mockResolvedValueOnce(receipt);
  await f.controller.runQueued(owner);
  await vi.advanceTimersByTimeAsync(1);
  expect(control).toHaveBeenCalledTimes(5);
  expect(control.mock.calls[4][1]).toEqual(control.mock.calls[0][1]);
  expect(owner.queuedInputs).toEqual([]);
  expect(owner.agentCommands).toEqual([]);
  await f.finish();
});

it('lets the user withdraw an idle Trace summary after the receipt retries expire', async () => {
  vi.useFakeTimers();
  const f = fixture(); await f.start();
  const owner = f.controller.current, control = vi.mocked(f.runtime.agentControl!);
  control.mockImplementation(() => new Promise(() => {}));
  const command = { type: 'compact' as const, requestId: 'unknown', instructions: 'Keep decisions' };
  const pending = expect(f.controller.agentCommand(owner.id, command)).rejects.toMatchObject({ code: 'AGENT_COMMAND_TIMEOUT' });
  await vi.advanceTimersByTimeAsync(135_000); await pending;
  expect(owner.queuePaused).toBe(true);
  expect(owner.queuedInputs).toMatchObject([{ id: 'unknown', compactControl: { instructions: 'Keep decisions' } }]);
  await f.controller.removeQueued(command.requestId);
  expect(owner.queuedInputs).toEqual([]);
  expect(owner.agentCommands).toEqual([]);
  expect(control).toHaveBeenCalledTimes(4);
  await f.finish();
});

it('preserves Trace instructions when a queued summary is saved in place', async () => {
  const f = fixture(); await f.start('placed');
  const owner = f.controller.current;
  await f.controller.agentCommand(owner.id, { type: 'compact', requestId: 'original', instructions: 'Keep decisions' });
  await f.controller.editQueued('original');
  await f.controller.send({ text: '/compact', params: { model: 'one' }, attachments: [] }, owner, true, 'edited', 'followUp', 'original');
  expect(owner.queuedInputs).toMatchObject([{ id: 'original', requestId: 'edited', compactControl: { instructions: 'Keep decisions' } }]);
  expect(owner.draft?.editingQueueId).toBeUndefined();
  const control = vi.mocked(f.runtime.agentControl!);
  control.mockResolvedValue({ requestId: 'edited', conversationId: 1, status: 'accepted', taskId: 8 });
  f.emit({ ...f.snapshot(), revision: 2 });
  await vi.waitFor(() => expect(control).toHaveBeenCalledOnce());
  expect(control.mock.calls[0][1]).toMatchObject({ type: 'compact', requestId: 'edited', instructions: 'Keep decisions' });
  await f.finish();
});

it.each(['failed', 'aborted'])('pauses pending messages after %s manual compaction until explicit resume', async status => {
  const f = fixture(); await f.start('placed');
  const owner = f.controller.current, initial = f.snapshot();
  const control = vi.mocked(f.runtime.agentControl!);
  const receipt = { requestId: 'summarize', conversationId: 1, status: 'accepted' as const, taskId: 7 };
  control.mockImplementation(async (_run, command) => command.type === 'compact' ? receipt
    : { requestId: command.requestId, conversationId: 1, status: 'accepted', submissionId: 8 });
  await f.controller.send({ text: '/summarize', params: { model: 'one' }, attachments: [] }, owner, true, 'summarize');
  await f.controller.send({ text: 'Wait', params: { model: 'one' }, attachments: [] }, owner, true, 'after');
  f.emit({ ...initial, revision: 2 });
  await vi.waitFor(() => expect(control).toHaveBeenCalledOnce());
  f.emit({ ...initial, revision: 3, receipts: [receipt], history: [
    { id: 7, conversationId: 1, kind: 'pi.compaction', label: 'pi.compaction', status, background: true, stopping: false, blockedOn: [] },
  ] });
  await new Promise(resolve => setImmediate(resolve));
  expect(owner.queuePaused).toBe(true);
  expect(owner.queuedInputs?.map(item => item.text)).toEqual(['Wait']);
  expect(control).toHaveBeenCalledOnce();
  await f.controller.runQueued(owner);
  await vi.waitFor(() => expect(control).toHaveBeenCalledTimes(2));
  expect(control.mock.calls[1][1]).toMatchObject({ type: 'submit', prompt: 'Wait' });
  await f.finish();
});

it('resumes a paused queue whose first item is a compaction with no intervening live task snapshot', async () => {
  const f = fixture(); await f.start('placed');
  const owner = f.controller.current, initial = f.snapshot();
  const control = vi.mocked(f.runtime.agentControl!);
  const receipt = { requestId: 'compact', conversationId: 1, status: 'accepted' as const, taskId: 12 };
  const turns = initial.turns.map(turn => ({ ...turn, status: 'unanswered' as const, reason: 'failed', answerId: undefined }));
  control.mockImplementation(async (_run, command) => {
    if (command.type !== 'compact') return { requestId: command.requestId, conversationId: 1, status: 'accepted', submissionId: 13 };
    f.emit({ ...initial, revision: 3, turns, receipts: [receipt], history: [
      { id: 12, conversationId: 1, kind: 'pi.compaction', label: 'pi.compaction', status: 'completed', background: true, stopping: false, blockedOn: [] },
    ] });
    return receipt;
  });
  for (const [text, id] of [['/compact', 'compact'], ['Continue', 'next']]) {
    await f.controller.send({ text, params: { model: 'one' }, attachments: [] }, owner, true, id);
  }
  f.emit({ ...initial, revision: 2, turns });
  expect(owner.queuePaused).toBe(true);
  expect(control).not.toHaveBeenCalled();
  await f.controller.runQueued(owner);
  await vi.waitFor(() => expect(control.mock.calls.map(([, command]) => command.type)).toEqual(['compact', 'submit']));
  expect(owner.queuedInputs).toEqual([]);
  await f.finish();
});

it('holds the next queued input until the acknowledged follow-up appears and finishes', async () => {
  const f = fixture(); await f.start('placed'); const owner = f.controller.current, initial = f.snapshot();
  const control = vi.mocked(f.runtime.agentControl!);
  control.mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted', submissionId: 3 }));
  for (const id of ['first', 'second', 'third']) await f.controller.send({ text: id, params: { model: 'one' }, attachments: [] }, owner, true, id);
  f.emit({ ...initial, revision: 2 });
  await vi.waitFor(() => expect(control).toHaveBeenCalled());
  const submitted = () => control.mock.calls.map(([, command]) => command.requestId);
  await f.controller.promoteQueued('first', owner, 'late-click');
  await f.controller.send({ text: 'first', params: { model: 'one' }, attachments: [] }, owner, true, 'first');
  expect(submitted()).toEqual(['first']);
  expect(owner.queuedInputs?.map(input => input.id)).toEqual(['second', 'third']);
  const first: AgentSessionTurn = { requestId: 'first', conversationId: 1, prompt: 'first', mode: 'followUp', status: 'placed', epoch: 0, items: [], entryId: 4 };
  f.emit({ ...initial, revision: 3, foreground: true, turns: [...initial.turns, first] });
  expect(submitted()).toEqual(['first']);
  f.emit({ ...initial, revision: 4, turns: [...initial.turns, { ...first, status: 'done', answerId: 5 }] });
  await vi.waitFor(() => expect(submitted()).toEqual(['first', 'second']));
  expect(owner.queuedInputs?.map(input => input.id)).toEqual(['third']);
  await f.finish();
});

it('does not restart the worker if Stop overtakes a pending Send now interruption', async () => {
  const f = fixture(); await f.start('placed'); const owner = f.controller.current, initial = f.snapshot();
  f.emit({ ...initial, revision: 2, foreground: true, turns: [{ ...initial.turns[0], status: 'placed', answerId: undefined }],
    tasks: [{ id: 42, kind: 'pi.generation', conversationId: 1, label: 'Reply', status: 'running', background: false, stopping: false, blockedOn: [] }] });
  await f.controller.send({ text: 'Next', params: { model: 'one' }, attachments: [] }, owner, true, 'next');
  let release!: () => void;
  const control = vi.mocked(f.runtime.agentControl!);
  control.mockImplementation(async (_run, command) => {
    if (command.type === 'cancel' && command.scope === 'task') await new Promise<void>(resolve => { release = resolve; });
    return { requestId: command.requestId, conversationId: 1, status: 'accepted' };
  });
  const promotion = f.controller.promoteQueued('next', owner, 'click');
  await vi.waitFor(() => expect(control).toHaveBeenCalledOnce());
  const stop = f.controller.stop(owner);
  release();
  await expect(promotion).rejects.toThrow(/Stopped|停止/);
  await stop;
  expect(control.mock.calls.map(([, command]) => command.type)).toEqual(['cancel', 'cancel']);
  expect(owner.queuedInputs?.map(input => input.id)).toEqual(['next']);
  expect(owner.queuePaused).toBe(true); expect(f.controller.running).toBe(false);
  expect(f.runtime.run).toHaveBeenCalledOnce();
});

it('persists a project follow-up before preparation and records a late rejection on that exact request', async () => {
  const f=fixture();await f.start();
  const owner=f.controller.current;
  const botOrigin={caller:{entryId:'editorial',runId:'run'},chain:['editorial']};
  owner.agentParameters!.botOrigin=botOrigin;
  let fail!: (error: Error) => void;
  vi.mocked(f.runtime.agentControl!).mockImplementationOnce(()=>new Promise((_resolve,reject)=>{fail=reject;}));
  await f.controller.send({text:'Review',params:{model:'one'},attachments:[],botOrigin},owner,true,'review');
  expect(owner.agentCommands?.[0]?.command.requestId).toBe('review');
  expect(f.controller.admitted(owner,'review')).toBe(true);
  fail(new Error('Preparation failed'));
  await vi.waitFor(()=>expect(owner.messages.at(-1)).toMatchObject({role:'assistant',sessionRequestId:'review',status:'failed',error:'Preparation failed'}));
  expect(owner.messages[1].status).toBe('success');
  expect(f.controller.admitted(owner,'review')).toBe(false);
  expect(owner.agentCommands).toEqual([]);
  await f.finish();
});

it('holds concurrent follow-ups while an actual submit command is still awaiting admission', async () => {
  const f = fixture(); await f.start(); const owner = f.controller.current;
  owner.queuePaused = true;
  let accept!: () => void;
  vi.mocked(f.runtime.agentControl!).mockImplementation((_run, command) => new Promise(resolve => { accept = () => resolve({ requestId: command.requestId, conversationId: 1, status: 'accepted' }); }));
  const first = f.controller.send({ text: 'First follow-up', params: { model: 'one' }, attachments: [] }, owner, true, 'first-follow-up');
  await vi.waitFor(() => expect(f.runtime.agentControl).toHaveBeenCalledOnce());
  await f.controller.send({ text: 'Next follow-up', params: { model: 'one' }, attachments: [] }, owner, true, 'next-follow-up');
  expect(f.runtime.agentControl).toHaveBeenCalledOnce();
  expect(owner.queuedInputs).toMatchObject([{ requestId: 'next-follow-up', hostQueued: true }]);
  accept(); await first; await f.finish();
});

it('keeps a failed Send now queued for explicit retry when the preceding reply completed successfully', async () => {
  const f = fixture(); await f.start('placed'); const entry = f.controller.current;
  await f.controller.send({ text: 'Priority', params: { model: 'one' }, attachments: [] }, entry, true, 'priority');
  const control = vi.mocked(f.runtime.agentControl!);
  control.mockRejectedValue(new Error('Admission failed'));
  // The terminal snapshot schedules automatic draining in the same tick as the click.
  f.emit({ ...f.snapshot(), revision: 2 });
  await expect(f.controller.promoteQueued('priority', entry, 'click')).rejects.toThrow('Admission failed');
  await new Promise(resolve => setImmediate(resolve));
  expect(control).toHaveBeenCalledOnce();
  expect(entry.queuePaused).toBe(true);
  expect(entry.queuedInputs?.map(input => input.id)).toEqual(['priority']);
  control.mockResolvedValueOnce({ requestId: 'priority', conversationId: 1, status: 'accepted', submissionId: 4 });
  await f.controller.promoteQueued('priority', entry, 'click');
  const expected = expect.objectContaining({ type: 'submit', requestId: 'priority', mode: 'reject' });
  expect(control.mock.calls.map(([, command]) => command)).toEqual([expected, expected]);
  expect(entry.queuedInputs).toEqual([]);
  await f.finish();
});

it('preserves old host queues across snapshots and restores a failed manual send into the latest queue array', async () => {
  const f = fixture(); await f.start(); const owner = f.controller.current, initial = f.snapshot();
  owner.queuePaused = true;
  const legacy = { id: 'legacy', text: 'Retain me', params: { model: 'one' }, attachments: [], createdAt: 1 };
  owner.queuedInputs = [legacy];
  f.emit({ ...initial, revision: 2 });
  expect(owner.queuedInputs).toMatchObject([{ ...legacy, hostQueued: true }]);
  vi.mocked(f.runtime.agentControl!).mockImplementation(async () => { f.emit({ ...initial, revision: 3 }); throw new Error('Submit failed'); });
  await expect(f.controller.promoteQueued('legacy')).rejects.toThrow('Submit failed');
  expect(owner.queuedInputs).toMatchObject([{ ...legacy, hostQueued: true }]);
  expect(owner.queuePaused).toBe(true);
  await f.finish();
});

it('cancels stored work without restarting an owner with unavailable credentials', async () => {
  const f = fixture(); await f.start(); await f.finish();
  await f.controller.stop();
  expect(f.runtime.agentControl).not.toHaveBeenCalled();
  expect(f.runs).toHaveLength(1);
  expect(f.runtime.cancelConversation).toHaveBeenCalledWith(f.controller.project, f.controller.current.id);
  expect(f.controller.current.messages[1].status).toBe('success');
});

it('retires a stored approval after its worker has exited without approving or losing history', async () => {
  const f = fixture(); await f.start(); await f.finish();
  const entry = f.controller.current, prior = structuredClone(entry.messages[1]);
  entry.messages.push({ id: 'waiting', role: 'assistant', content: 'Checking', status: 'waiting_for_input',
    pendingInput: { requestId: 'approval', nodeName: 'tool', title: 'Approve?', params: [], metadata: { type: 'tool-approval' } } });
  await f.controller.stop();
  expect(f.runtime.cancelConversation).toHaveBeenCalledWith(f.controller.project, entry.id);
  expect(f.runtime.agentControl).not.toHaveBeenCalled();
  expect(entry.messages[1]).toEqual(prior);
  expect(entry.messages.at(-1)).toMatchObject({ id: 'waiting', content: 'Checking', status: 'aborted' });
  expect(entry.messages.at(-1)?.pendingInput).toBeUndefined();
  expect(f.save).toHaveBeenCalled();
});

it('does not recover a parked tool just because the durable snapshot still has a placed turn', async () => {
  const f = fixture(); await f.start('placed');
  const pending = { requestId: 'approval', nodeName: 'tool', title: 'Approve?', params: [], metadata: { type: 'tool-approval' } };
  f.runs[0].finish({ status: 'waiting_for_input', pendingUserInput: pending }); await f.controller.idle();
  const entry = f.controller.current, answer = entry.messages[1];
  f.controller.recover(); f.controller.recover();
  expect(f.runtime.run).toHaveBeenCalledTimes(1);
  expect(answer.pendingInput?.requestId).toBe('approval');
  await f.controller.resume(answer.id!, 'approval', { approved: true });
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  await f.finish();
});

it('settles a stopped follow-up when the owner exits before its final snapshot', async () => {
  const f = fixture(); await f.start(); const owner = f.controller.current, initial = f.snapshot();
  owner.agentInputs = { next: { id: 'next', text: 'Active follow-up', params: { model: 'one' }, attachments: [], createdAt: 1 } };
  f.emit({ ...initial, revision: 2, foreground: true, turns: [...initial.turns,
    { requestId: 'next', conversationId: 1, prompt: 'Active follow-up', mode: 'followUp', status: 'placed', epoch: 0, items: [] }] });
  owner.queuedInputs = [{ id: 'queued', text: 'Keep me', params: { model: 'one' }, attachments: [], createdAt: 2 }];
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted' }));
  await f.controller.stop();
  expect(owner.messages.filter(message => message.role === 'assistant').map(message => message.status)).toEqual(['success', 'aborted']);
  expect(f.controller.running).toBe(false);
  expect(owner.queuedInputs).toMatchObject([{ id: 'queued', hostQueued: true }]);
  expect(owner.queuePaused).toBe(true);
});

it('pauses the user queue for direct foreground Stop even when no turn changes status', async () => {
  const f = fixture(); await f.start(); const owner = f.controller.current;
  owner.queuedInputs = ['one', 'two'].map(id => ({ id, text: id, params: { model: 'one' }, attachments: [], createdAt: 1, hostQueued: true }));
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted' }));
  await f.controller.agentCommand(owner.id, { type: 'cancel', scope: 'foreground', requestId: 'stop' });
  await f.controller.removeQueued('one');
  expect(owner.queuePaused).toBe(true); expect(owner.queuedInputs?.map(input => input.id)).toEqual(['two']);
  expect(f.runtime.agentControl).toHaveBeenCalledOnce();
  await f.finish();
});

it('retains never-placed Core input after cancellation and manually resubmits it with a fresh identity', async () => {
  const f = fixture(); await f.start(); const owner = f.controller.current, initial = f.snapshot();
  const input = { id: 'core-queued', requestId: 'core-queued', text: 'Never started', params: { model: 'one' }, attachments: [], createdAt: 1 };
  owner.agentInputs = { 'core-queued': input };
  const turn: AgentSessionTurn = { requestId: input.id, conversationId: 1, prompt: input.text, mode: 'followUp', status: 'queued', epoch: 0, items: [] };
  f.emit({ ...initial, revision: 2, turns: [...initial.turns, turn] });
  f.emit({ ...initial, revision: 3, turns: [...initial.turns, { ...turn, status: 'unanswered', reason: 'aborted' }] });
  const retained = owner.queuedInputs![0];
  expect(retained).toMatchObject({ id: input.id, text: input.text, hostQueued: true });
  expect(retained.requestId).not.toBe(input.id); expect(owner.queuePaused).toBe(true);
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => ({ requestId: command.requestId, conversationId: 1, status: 'accepted' }));
  await f.controller.promoteQueued(retained.id);
  expect(f.runtime.agentControl).toHaveBeenCalledExactlyOnceWith(owner.activeRunId,
    expect.objectContaining({ type: 'submit', requestId: retained.requestId, prompt: input.text, mode: 'reject' }), owner.id, []);
  expect(owner.queuedInputs).toEqual([]);
  await f.finish();
});

it('keeps a healthy durable worker warm on clean Stop and reuses it on the next Send until removal', async () => {
  const f = fixture(); await f.start('placed'); const owner = f.controller.current, initial = f.snapshot();
  const runId = owner.activeRunId!;
  vi.mocked(f.runtime.agentControl!).mockImplementation(async (_run, command) => {
    if (command.type === 'cancel') {
      f.emit({ ...initial, revision: 2, foreground: false, tasks: [],
        turns: initial.turns.map(turn => ({ ...turn, status: 'unanswered', reason: 'aborted' })) });
      return { requestId: command.requestId, conversationId: 1, status: 'accepted' };
    }
    return { requestId: command.requestId, conversationId: 1, status: 'accepted', submissionId: 2 };
  });
  await f.controller.stop(owner, 'warm-stop');
  expect(f.runtime.cancel).not.toHaveBeenCalled();
  expect(f.runtime.cancelConversation).not.toHaveBeenCalled();
  expect(owner.activeRunId).toBe(runId);
  expect(owner.agentInterrupted).toBeUndefined();
  expect(f.controller.running).toBe(false);
  expect(f.controller.reloadBusy).toBe(false);
  expect(owner.messages[1].status).toBe('aborted');
  expect(owner.messages[1].cancelRequested).toBeUndefined();

  await f.controller.send({ text: 'Follow up right after stop', params: { model: 'one' }, attachments: [] }, owner, true, 'next-after-stop');
  expect(f.runtime.run).toHaveBeenCalledOnce();
  expect(f.runtime.agentControl).toHaveBeenLastCalledWith(runId,
    expect.objectContaining({ type: 'submit', requestId: 'next-after-stop', prompt: 'Follow up right after stop' }), owner.id, []);

  await f.controller.remove(owner.id);
  expect(f.runtime.cancel).toHaveBeenCalledExactlyOnceWith(runId);
  expect(f.runtime.deleteConversation).toHaveBeenCalledWith(f.controller.project, owner.id);
});

it('immediately interrupts a booting durable worker when Stop arrives before agentReady', async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.controller.send({ text: 'Booting', params: { model: 'one' }, attachments: [] });
  await vi.waitFor(() => expect(f.runs).toHaveLength(1));
  const owner = f.controller.current;
  // Simulate an older persisted agent snapshot on a newly booting replacement worker.
  owner.agent = f.snapshot();
  const runId = owner.activeRunId!;
  await f.controller.stop(owner, 'boot-stop');
  expect(f.runtime.agentControl).not.toHaveBeenCalled();
  expect(f.runtime.cancel).toHaveBeenCalledExactlyOnceWith(runId);
  expect(f.runtime.cancelConversation).toHaveBeenCalledWith(f.controller.project, owner.id);
  expect(owner.activeRunId).toBeUndefined();
  expect(owner.messages[1].status).toBe('aborted');
});

it('queues the smaller context window until the current durable turn finishes', async () => {
  const f = fixture();
  f.controller.project.fields[0].userModelContextWindows = {
    one: { defaultWindow: 272_000, options: [272_000, 1_000_000] },
  };
  await f.controller.send({ text: 'First', params: { model: 'one', contextWindow: '1000000' }, attachments: [] });
  await vi.waitFor(() => expect(f.runs).toHaveLength(1));
  const initial = f.snapshot();
  f.emit({ ...initial, foreground: true, turns: initial.turns.map(turn => ({ ...turn, status: 'placed' })) });
  const owner = f.controller.current;
  expect(vi.mocked(f.runtime.run).mock.calls[0][0].args).toContain('--context-window');

  await f.controller.send({ text: 'Use the default window', params: { model: 'one', contextWindow: '' }, attachments: [] }, owner, true, 'smaller-window');
  expect(owner.queuedInputs).toEqual([expect.objectContaining({ id: 'smaller-window', hostQueued: true })]);
  expect(f.runtime.cancel).not.toHaveBeenCalled();
  expect(f.runtime.agentControl).not.toHaveBeenCalled();

  f.emit({ ...initial, revision: 2 });
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  const request = vi.mocked(f.runtime.run).mock.calls[1][0];
  expect(request).toMatchObject({ resumeAgent: true, conversationId: owner.id });
  expect(request.args).not.toContain('--context-window');
  expect(owner.messages[1]).toMatchObject({ content: 'First answer', status: 'success' });

  f.emit({
    ...initial, ownerId: 'smaller-window-owner', revision: 1,
    receipts: [{ requestId: 'smaller-window', conversationId: 1, status: 'accepted', submissionId: 4 }],
    turns: [...initial.turns, {
      requestId: 'smaller-window', conversationId: 1, prompt: 'Use the default window', mode: 'followUp',
      status: 'done', epoch: 0, entryId: 3, answerId: 4, items: [],
    }],
  });
  await f.finish();
});

it('keeps a reattached worker alive when switching to a system model with display pricing metadata', async () => {
  const settings: import('steamharness').UserSettings = {
    agent: {
      permissionPolicy: 'auto',
      models: [
        { id: 'system_sol', name: 'GPT-6.2 Sol', model: 'gpt-6.2-sol', source: 'system', credentialId: 'model:gpt-6.2-sol' },
        { id: 'custom_terra', name: 'GPT-6.1 Terra', model: 'gpt-6.1-terra', source: 'third-party', apiKind: 'openai-responses', baseUrl: 'https://example.invalid/v1', apiKey: 'sk-test-key' },
      ],
      modelAttributes: {
        system_sol: { contextWindow: 272_000, contextWindowOptions: [272_000, 1_000_000], cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } },
        custom_terra: { contextWindow: 272_000, contextWindowOptions: [272_000] },
      },
      unavailableSystemModels: [{ model: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' }],
    },
  };
  const f = fixture(undefined, () => settings);
  await f.controller.send({ text: 'First', params: { model: 'custom_terra' }, attachments: [] });
  await vi.waitFor(() => expect(f.runs).toHaveLength(1));
  const initial = f.snapshot();
  f.emit(initial);
  const owner = f.controller.current;

  const sending = f.controller.send({ text: 'Switch to Sol', params: { model: 'system_sol' }, attachments: [] }, owner, true, 'switch-sol');
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  const cancelsBeforeInitialSnapshot = vi.mocked(f.runtime.cancel).mock.calls.length;
  // Reattached worker emits an idle snapshot before processing initialCommands.
  f.emit({ ...initial, ownerId: 'sol-owner', revision: 1 });
  await Promise.resolve();
  expect(vi.mocked(f.runtime.cancel)).toHaveBeenCalledTimes(cancelsBeforeInitialSnapshot);

  f.emit({
    ...initial,
    ownerId: 'sol-owner',
    revision: 2,
    receipts: [{ requestId: 'switch-sol', conversationId: 1, status: 'accepted', submissionId: 4 }],
    turns: [...initial.turns, {
      requestId: 'switch-sol', conversationId: 1, prompt: 'Switch to Sol', mode: 'followUp', status: 'done', epoch: 0, entryId: 3, answerId: 4,
      items: [{ id: 'sol-reply', title: 'Output', content: 'Hello from Sol', contentType: 'markdown', collapsed: false }],
    }],
  });
  await sending;
  expect(owner.messages.at(-1)).toMatchObject({ status: 'success', content: 'Hello from Sol', model: 'system_sol' });
  await f.finish();
});

it('defers background configuration reloads while a reattached worker is still confirming a pending submit command', async () => {
  let revision = 0;
  const f = fixture(() => revision);
  await f.start();
  const owner = f.controller.current, initial = f.snapshot();

  const sending = f.controller.send({ text: 'Wait for confirmation', params: { model: 'two' }, attachments: [] }, owner, true, 'pending-submit');
  await vi.waitFor(() => expect(f.runs).toHaveLength(2));
  const cancelsBeforeReload = vi.mocked(f.runtime.cancel).mock.calls.length;

  // Initial idle snapshot arrives while submit is still awaiting its receipt.
  f.emit({ ...initial, ownerId: 'reattached', revision: 1 });
  revision = 1;
  f.controller.configurationChanged();
  await Promise.resolve();
  expect(vi.mocked(f.runtime.cancel)).toHaveBeenCalledTimes(cancelsBeforeReload);

  f.emit({
    ...initial,
    ownerId: 'reattached',
    revision: 2,
    receipts: [{ requestId: 'pending-submit', conversationId: 1, status: 'accepted', submissionId: 4 }],
    turns: [...initial.turns, {
      requestId: 'pending-submit', conversationId: 1, prompt: 'Wait for confirmation', mode: 'followUp', status: 'done', epoch: 0, entryId: 3, answerId: 4,
      items: [{ id: 'confirmed-reply', title: 'Output', content: 'Confirmed', contentType: 'markdown', collapsed: false }],
    }],
  });
  await sending;
  // Once the command is confirmed and the turn completes, the deferred reload retires the idle worker.
  await vi.waitFor(() => expect(vi.mocked(f.runtime.cancel)).toHaveBeenCalledTimes(cancelsBeforeReload + 1));
  await f.controller.idle();
});
