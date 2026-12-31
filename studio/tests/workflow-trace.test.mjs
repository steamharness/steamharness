const key = project => `${project.uri}#entry=${project.entryId}`;
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { register } from 'tsx/esm/api';
import { runInNewContext } from 'node:vm';
register();
const { TraceStore } = await import('../extensions/studio-workstation/src/workflow-trace-store.ts');
const { traceRows, filterTraceRows } = await import('../extensions/studio-workstation/webview/trace-model.ts');
const { projectFrameHtml } = await import('../extensions/studio-workstation/src/workflow-webview.ts');
const project = (id, projectType = 'bot') => ({ entryId: 'main', aggregateName: id, id, name: id, uri: `file:///${id}`, projectType });
const snapshot = (project, extra = {}) => ({ project, ...extra });
const send = (binding, snapshot) => binding.receive({ type: 'workflow-trace', version: 1, kind: 'state', snapshot });

test('model request reads are scoped to the selected conversation and discard replies after navigation', async () => {
  const store = new TraceStore(), bot = project('llm');
  store.update([bot], bot);
  const reply = { id: 'reply', role: 'assistant', modelRequestExecutionId: 'answer', events: [
    { type: 'node_started', executionId: 'earlier', nodeName: 'output', metadata: { type: 'llm-stream', title: 'bot-llm-answer' } },
    { type: 'node_started', executionId: 'answer', nodeName: 'output', metadata: { type: 'llm-stream', title: 'bot-llm-answer' } },
    { type: 'node_started', executionId: 'unrelated', nodeName: 'another-node' },
  ] };
  const trace = snapshot(bot, { activeId: 'current', sessions: [{ id: 'current', messages: [reply] }, { id: 'other', messages: [reply] }] });
  const rows = traceRows(trace, {});
  const target = { sessionId: 'current', messageId: 'reply', executionId: 'answer' };
  assert.deepEqual(rows.filter(row => row.title === 'bot-llm-answer').map(row => row.modelRequest), [undefined, target]);
  assert.equal(rows.find(row => row.title === 'another-node')?.modelRequest, undefined);
  let count = 0, finish;
  const binding = store.bind(bot, 1, () => {}, () => { count++; return new Promise(resolve => { finish = resolve; }); });
  send(binding, trace);
  assert.equal(await store.readModelRequest(target), undefined, 'unconnected');
  binding.receive({ type: 'workflow-trace', version: 1, kind: 'status', status: 'connected' });
  assert.equal(await store.readModelRequest({ ...target, sessionId: 'other' }), undefined);
  assert.equal(await store.readModelRequest({ ...target, executionId: 'earlier' }), undefined);
  const reading = store.readModelRequest(target);
  assert.equal(count, 1);
  store.select(key(bot), { sessionId: 'other' });
  finish({ systemPrompt: 'private prompt' });
  assert.equal(await reading, undefined);
  const other = store.readModelRequest({ ...target, sessionId: 'other' });
  finish({ model: 'test' });
  assert.deepEqual(await other, { model: 'test' });
});

test('trace connections reject late data, mismatched project identities and stale disposal', () => {
  const store = new TraceStore(), a = project('a'), b = project('b'); store.update([a, b], a);
  const old = store.bind(a, 1, () => {}), next = store.bind(a, 1, () => {});
  send(old, snapshot(a, { activeId: 'stale' })); assert.equal(store.state().snapshot, undefined);
  send(next, snapshot(b)); assert.equal(store.state().snapshot, undefined);
  send(next, snapshot(a, { activeId: 'correct' })); old.dispose(); assert.equal(store.hasConnection(key(a)), true);
  assert.equal(store.state().snapshot.activeId, 'correct');
  store.select(key(b)); assert.equal(store.state().snapshot, undefined);
  store.update([b]); send(next, snapshot(a)); assert.equal(store.availableProjects().length, 1);
});

test('trace instances share live runs and connection replacement while keeping project and run selections independent', () => {
  const store = new TraceStore(), a = project('a', 'workflow'), b = project('b', 'workflow'); store.update([a, b], a);
  const original = store.bind(a, 1, () => {}); send(original, snapshot(a, { runs: [{ id: 'old' }], run: { id: 'latest' } }));
  const second = store.fork(); second.select(key(b));
  assert.equal(store.selection.projectUri, key(a)); assert.equal(second.selection.projectUri, key(b));
  second.select(key(a), { runId: 'old' });
  const replaced = store.bind(a, 1, () => {}); original.dispose();
  send(replaced, snapshot(a, { runs: [{ id: 'old' }], run: { id: 'new', logs: 'live output' } }));
  assert.equal(second.hasConnection(key(a)), true); assert.equal(second.selection.runId, 'old');
  assert.equal(second.state().snapshot.run.logs, 'live output'); assert.equal(store.selection.runId, undefined);
  replaced.dispose(); assert.equal(second.state().status, 'closed');
});
test('a new trace instance starts at the default project without inheriting another view target', () => {
  const store = new TraceStore(), a = project('a', 'workflow'), b = project('b', 'workflow');
  store.update([a, b], a);
  store.select(key(b), { runId: 'historical', sessionId: 'old-session', messageId: 'old-message' });
  const second = store.fork(); second.update([a, b], a);
  assert.deepEqual(second.selection, { projectUri: key(a) });
  assert.deepEqual(store.selection, { projectUri: key(b), runId: 'historical', sessionId: 'old-session', messageId: 'old-message' });
});

test('the board dock follows the clicked child without overwriting a live entry or another trace tool', async () => {
  const board = { ...project('orbit', 'kanban'), entries: [
    { type: 'bot', entryId: 'captain', name: 'Captain' }, { type: 'workflow', entryId: 'planner', name: 'Planner' },
  ] };
  const bot = { ...project('orbit'), entryId: 'captain', name: 'Captain' };
  const store = new TraceStore();
  store.update([board, bot], board);
  const live = store.bind(bot, 1, () => assert.fail('must not route a board command to the live Bot'));
  send(live, snapshot(bot, { activeId: 'other-session' }));
  const independent = store.fork();
  independent.select(key(bot));
  const noCommands = () => assert.fail('no commands or private model requests through a board');
  const binding = store.bind(board, 1, noCommands, noCommands);
  const session = { id: 's', title: 'Trip', messages: [
    { role: 'user', content: 'Question' }, { role: 'assistant', id: 'answer', runId: 'run', content: 'Answer' },
    { role: 'user', content: 'Other input' }, { role: 'assistant', id: 'another', content: 'Other reply' },
  ] };
  const target = { sessionId: 's', messageId: 'answer', runId: 'run' };
  const data = snapshot(bot, { activeId: 's', sessions: [session] });
  const event = { type: 'workflow-trace', version: 1, kind: 'entry', snapshot: data, target };
  for (const update of [
    { target: { ...target, messageId: 'another' } }, { target: { ...target, sessionId: 'foreign' } },
    { snapshot: { ...data, project: { ...bot, id: 'different' } } },
    { snapshot: { ...data, project: { ...bot, entryId: 'missing' } } },
    { snapshot: { ...data, sessions: [{ ...session, origin: 'host' }] } },
    { snapshot: { ...data, sessions: [session, session] } }, { kind: 'open' },
  ]) assert.equal(binding.receive({ ...event, ...update }), false);
  assert.equal(store.availableProjects().length, 1);
  assert.equal(binding.receive(event), true);
  const dock = store.fork(key(board));
  dock.update([board, bot], board);
  const first = dock.state();
  assert.deepEqual(first.selection, { projectUri: key(board), ...target });
  assert.equal(first.projects.find(item => item.uri === key(board)).name, 'orbit / Captain');
  assert.equal(first.modelRequests, false);
  assert.equal(first.status, 'snapshot');
  assert.deepEqual(traceRows(first.snapshot, first.selection).map(row => row.preview), ['Question', 'Answer']);
  assert.equal(await dock.readModelRequest({ sessionId: 's', messageId: 'answer', executionId: 'secret' }), undefined);
  assert.equal(dock.action({ type: 'agent', sessionId: 's' }), false);
  dock.select(key(board), { sessionId: 's', messageId: 'another' });
  assert.equal(dock.state().selection.messageId, 'another');
  const planner = { ...bot, projectType: 'workflow', entryId: 'planner' };
  const next = { ...event, snapshot: snapshot(planner, { run: { id: 'flight', title: 'Flight' } }), target: { runId: 'flight' } };
  assert.equal(binding.receive(next), true);
  dock.update([board, bot], board);
  assert.equal(dock.state().selection.runId, 'flight');
  assert.equal(dock.state().snapshot.project.name, 'Planner');
  assert.equal(dock.state().reveal, first.reveal + 1);
  assert.equal(independent.state().snapshot.activeId, 'other-session');
  assert.equal(independent.state().projects.length, 1);
  binding.dispose();
  assert.equal(binding.receive(event), false);
  assert.equal(dock.state().snapshot, undefined);
});

test('late board trace messages cannot replace a newer binding or revive a removed project', () => {
  const board = { ...project('board', 'kanban'), entries: [{ type: 'workflow', entryId: 'child', name: 'Child' }] };
  const store = new TraceStore();
  store.update([board]);
  const open = (binding, runId) => binding.receive({
    type: 'workflow-trace', version: 1, kind: 'entry', target: { runId },
    snapshot: snapshot({ ...board, entryId: 'child', projectType: 'workflow' }, { run: { id: runId } }),
  });
  const old = store.bind(board, 1, () => {});
  assert.equal(open(old, 'old'), true);
  const latest = store.bind(board, 1, () => {});
  assert.equal(open(old, 'late'), false);
  assert.equal(open(latest, 'current'), true);
  old.dispose();
  assert.equal(store.state().snapshot.run.id, 'current');
  store.update([]);
  assert.equal(open(latest, 'after-removal'), false);
  assert.equal(store.state().snapshot, undefined);
  assert.deepEqual(store.availableProjects(), []);
});

test('a different project at a reused location does not inherit cached execution data', () => {
  const store = new TraceStore(), first = project('original', 'workflow');
  const next = { ...first, id: 'replacement' };
  store.update([first], first);
  const original = store.bind(first, 1, () => {});
  send(original, snapshot(first, { run: { id: 'old', logs: 'previous project' } }));
  store.bind(next, 1, () => {});
  store.select(key(next), { runId: 'old' });
  assert.equal(store.state().snapshot, undefined);
  assert.equal(store.state().run, undefined);
});

test('the right-hand tool receives repeat direct Bot opens but a detached trace keeps its selection', () => {
  const store = new TraceStore(), bot = project('assistant');
  store.update([bot], bot);
  const binding = store.bind(bot, 1, () => assert.fail('Bot turns do not query Workflow history'));
  send(binding, snapshot(bot));
  const open = messageId => binding.receive({ type: 'workflow-trace', version: 1, kind: 'open', target: { sessionId: 's', messageId, runId: 'r' } });
  open('first');
  const dock = store.fork(key(bot)), detached = store.fork();
  detached.select(key(bot), { messageId: 'pinned' });
  assert.equal(dock.state().selection.messageId, 'first');
  open('second');
  assert.equal(dock.state().selection.messageId, 'second');
  assert.equal(detached.state().selection.messageId, 'pinned');
});

test('assistant frames create independent conversations and restore the last selection across new service ports', () => {
  const render = (mode, saved, port = 3000, selection, rememberConversation = false) => {
    const listeners = {}, child = { postMessage() {} }, frame = { contentWindow: child, addEventListener() {} };
    let state; const posted = [];
    const html = projectFrameHtml(`http://127.0.0.1:${port}/#session=token`, 'Assistant', 'file:///project', 'dark', 'nonce', 'en', undefined, mode,
      false, false, true, selection, { rememberConversation });
    runInNewContext(html.match(/<script nonce="nonce">([\s\S]*?)<\/script>/)[1], {
      URL, acquireVsCodeApi: () => ({ getState: () => saved, setState: value => { state = JSON.parse(JSON.stringify(value)); }, postMessage: value => posted.push(value) }),
      document: { getElementById: () => frame }, addEventListener: (type, listener) => { listeners[type] = listener; },
    });
    return { url: new URL(frame.src), posted, state: () => state, select: (id, create, extra = {}) => listeners.message({
      source: child, origin: `http://127.0.0.1:${port}`, data: { type: 'workflow-navigation', version: 1, id, create }, ...extra,
    }) };
  };
  const first = render('new'), second = render('new');
  const id = first.url.searchParams.get('conversationId');
  assert.ok(id); assert.notEqual(id, second.url.searchParams.get('conversationId'));
  assert.equal(first.url.searchParams.get('createConversation'), '1');
  assert.equal(first.url.hash, '#session=token');
  assert.equal(first.state().conversationView.conversation.create, true);
  const selected = '12345678-1234-1234-1234-123456789abc';
  for (const extra of [{ source: {} }, { origin: 'http://foreign' }]) { first.select(selected, false, extra); }
  first.select('invalid', false); first.select(selected, 'true');
  assert.equal(first.state().conversationView.conversation.id, id);
  first.select(id, false); first.select(selected, false);
  const restored = render('restore', first.state(), 4000);
  assert.equal(restored.url.searchParams.get('projectView'), first.url.searchParams.get('projectView'));
  assert.equal(restored.url.searchParams.get('conversationId'), selected);
  assert.equal(restored.url.searchParams.has('createConversation'), false);
  assert.equal(second.state().conversationView.conversation.create, true);
  const pending = render('restore', second.state());
  assert.equal(pending.url.searchParams.get('conversationId'), second.url.searchParams.get('conversationId'));
  assert.equal(pending.url.searchParams.get('createConversation'), '1');
  const legacy = render('restore', { projectUri: 'file:///project' });
  assert.equal(legacy.url.searchParams.has('conversationId'), false);
  const changed = render('new', { ...first.state(), projectUri: 'file:///other' });
  assert.notEqual(changed.url.searchParams.get('conversationId'), selected);
  assert.deepEqual(first.posted, []);
  const resumed = render('new', undefined, 5000, { id: selected, revision: crypto.randomUUID(), resume: true }, true);
  assert.equal(resumed.url.searchParams.get('resumeConversation'), selected);
  assert.equal(resumed.url.searchParams.has('studioConversation'), false);
  assert.notEqual(resumed.url.searchParams.get('conversationId'), selected);
  assert.equal(resumed.url.searchParams.get('createConversation'), '1');
  resumed.select(selected, false, { origin: 'http://foreign' });
  resumed.select(selected, true);
  assert.deepEqual(resumed.posted, []);
  resumed.select(selected, false);
  assert.deepEqual(structuredClone(resumed.posted), [{ type: 'workflow-navigation', version: 1, id: selected, create: false }]);
});
test('Kanban and a background assistant do not add a trace tab to an ordinary workspace', () => {
  const store = new TraceStore(), assistant = { ...project('assistant'), assistant: { standalone: true } };
  store.update([project('board', 'kanban')]); const binding = store.bind(assistant, 1, () => {});
  send(binding, snapshot(assistant)); assert.equal(store.availableProjects().length, 0);
  assert.equal(binding.receive({ type: 'workflow-trace', version: 1, kind: 'open', target: { messageId: 'reply' } }), true);
  assert.equal(store.availableProjects().length, 1); assert.equal(store.state().selection.messageId, 'reply');
  binding.dispose(); assert.equal(store.availableProjects().length, 0);
});
test('Workflow history stays independent of editor selection and survives partial history pages', () => {
  const store = new TraceStore(), a = project('a', 'workflow'), sent = []; store.update([a]);
  const binding = store.bind(a, 1, message => sent.push(message));
  send(binding, snapshot(a, { runs: [{ id: 'old' }], run: { id: 'latest' }, history: { query: '', hasMore: true } }));
  store.select(key(a), { runId: 'old' }); store.request('run', 'old');
  assert.equal(sent[0].traceCommand.runId, 'old');
  binding.receive({ type: 'workflow-trace', version: 1, kind: 'run', runId: 'old', run: { id: 'old', logs: 'old logs' } });
  send(binding, snapshot(a, { runs: [{ id: 'latest' }], run: { id: 'latest' }, history: { query: 'filtered', hasMore: false } }));
  assert.equal(store.state().run.logs, 'old logs'); assert.equal(store.state().snapshot.run.id, 'latest');
  binding.dispose(); assert.equal(store.state().status, 'closed'); assert.equal(store.state().run.logs, 'old logs');
});
test('streamed tools are reconciled once with final items and retain actual timings, arguments and results', () => {
  const item = { id: 'tool-1', metadata: { kind: 'agent-part', partType: 'tool', status: 'success' },
    content: { type: 'tool', tool: 'bash', input: { command: 'git status' }, output: 'clean', status: 'success' } };
  const data = snapshot(project('a'), { activeId: 's', sessions: [{ id: 's', messages: [
    { id: 'user', role: 'user', content: 'Inspect', createdAt: 1000 },
    { id: 'answer', role: 'assistant', status: 'success', items: [item], events: [
      { type: 'node_chunk', timestamp: new Date(1100).toISOString(), chunk: { type: 'output_item_start', item } },
      { type: 'node_chunk', timestamp: new Date(1300).toISOString(), chunk: { type: 'output_item_end', itemId: item.id } },
    ], report: { nodes: [], logs: 'Raw log\nsecond line' } },
  ] }] });
  const rows = traceRows(data, { sessionId: 's', messageId: 'answer' }); const tool = rows.find(row => row.lane === 'tool');
  assert.equal(rows.filter(row => row.lane === 'tool').length, 1); assert.equal(tool.durationMs, 200);
  assert.match(tool.preview, /git status/); assert.match(tool.preview, /clean/);
  assert.equal(rows[0].preview, 'Inspect'); assert.match(rows.at(-1).preview, /second line/);
  assert.equal(filterTraceRows(rows, 'SECOND LINE', 'duration').length, 1);
  assert.ok(!filterTraceRows(rows, '', 'calls').some(row => row.lane === 'input' || row.lane === 'log'));
});
test('pending nodes and tool calls reflect paused, failed and stopped runs without invented time', () => {
  for (const [status, expected] of [['waiting_for_input', 'waiting'], ['failed', 'failed'], ['aborted', 'stopped']]) {
    const rows = traceRows(snapshot(project('a', 'workflow'), { run: { id: 'run', title: 'Run', status,
      nodes: [{ executionId: 'node', name: 'Node', status: 'running' }],
      items: [{ id: 'call', metadata: { kind: 'agent-part', partType: 'tool', status: 'running' }, content: { type: 'tool', tool: 'read', input: { path: 'README' }, status: 'running' } }] } }), {});
    for (const row of rows.filter(row => row.lane !== 'input')) { assert.equal(row.status, expected); assert.equal(row.start, undefined); assert.equal(row.durationMs, undefined); }
  }
});
test('selecting one conversation reply does not leak other rounds or sessions', () => {
  const data = snapshot(project('a'), { activeId: 's', sessions: [{ id: 's', messages: [
    { role: 'user', content: 'first' }, { id: 'first', role: 'assistant', content: 'first answer' },
    { role: 'user', content: 'second' }, { id: 'second', role: 'assistant', content: 'second answer' },
  ] }, { id: 'other', messages: [{ role: 'user', content: 'private-other' }] }] });
  const text = JSON.stringify(traceRows(data, { messageId: 'second' }));
  assert.match(text, /second answer/); assert.doesNotMatch(text, /first answer|private-other/);
});

test('reopening the CLI reloads a selected historical trace and failed lookups stop retrying', () => {
  const store = new TraceStore(), a = project('a', 'workflow'), requests = []; store.update([a]); store.select(key(a), { runId: 'old' });
  let binding = store.bind(a, 1, message => requests.push(message));
  const data = snapshot(a, { runs: [{ id: 'old' }], run: { id: 'latest', status: 'running' }, running: true });
  send(binding, data); assert.equal(requests.length, 1); assert.equal(store.state().loading, true);
  send(binding, data); assert.equal(requests.length, 1);
  binding.receive({ type: 'workflow-trace', version: 1, kind: 'run', runId: 'old', error: 'missing' });
  send(binding, data); assert.equal(requests.length, 1); assert.equal(store.state().error, 'missing');
  binding.dispose(); assert.equal(store.state().loading, false); assert.equal(store.state().snapshot.running, false);
  assert.equal(store.state().snapshot.run.status, 'interrupted');
  binding = store.bind(a, 1, message => requests.push(message)); send(binding, data); assert.equal(requests.length, 2);
});

test('model classification uses Core metadata and preserves node display names', () => {
  const data = snapshot(project('a', 'workflow'), { run: { id: 'r', status: 'success', title: 'Run', nodes: [
    { executionId: 'model', name: 'output', kind: 'stream', metadata: { type: 'llm-stream', title: 'Draft' }, status: 'success' },
    { executionId: 'parse', name: 'input', metadata: { type: 'input', title: 'iteration' }, status: 'success' },
  ], items: [{ content: 'Local result' }] } });
  const rows = traceRows(data, {});
  assert.equal(rows.find(row => row.lane === 'model').title, 'Draft');
  assert.equal(rows.find(row => row.title === 'iteration').lane, 'node');
  assert.equal(rows.find(row => row.preview === 'Local result').lane, 'output');
});

test('the outer webview configures an immediately loaded frame and validates trace and account messages', () => {
  const html = projectFrameHtml('http://127.0.0.1:3000/', 'Example', 'file:///project', 'dark', 'nonce', 'zh-cn', undefined, undefined, false, true, true, undefined, { localFilePaths: true, contextMenuId: 'menu-1' });
  const listeners = {}, sent = [], frameMessages = [], contextMenus = [], child = { postMessage: (...args) => frameMessages.push(args) };
  let frameContext;
  const frame = { contentWindow: child, addEventListener: (name, callback) => { listeners[name] = callback; },
    setAttribute: (_key, value) => { frameContext = JSON.parse(value); },
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 400, height: 300 }),
    dispatchEvent: event => contextMenus.push({ type: event.type, ...event }),
    set src(value) {
      assert.equal(new URL(value).searchParams.get('projectLocale'), 'zh-CN');
      assert.equal(typeof listeners.load, 'function');
      assert.equal(typeof listeners.message, 'function');
      listeners.load();
    },
  };
  const document = { body: { removeAttribute() {} }, activeElement: frame, documentElement: { dataset: { vscodeNativeClipboard: '1' } }, getElementById: () => frame };
  runInNewContext(html.match(/<script nonce="nonce">([\s\S]*?)<\/script>/)[1], {
    URL, setTimeout() {}, clearTimeout() {}, acquireVsCodeApi: () => ({ setState() {}, postMessage: message => sent.push(message) }),
    document,
    addEventListener: (name, callback) => { listeners[name] = callback; },
    MouseEvent: class { constructor(type, options) { this.type = type; Object.assign(this, options); } },
    Event: class { constructor(type, options) { this.type = type; Object.assign(this, options); } },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(frameMessages)), [[{ type: 'workflow-host', theme: 'dark', locale: 'zh-CN', keyboardVersion: 1, traceVersion: 1, clipboardVersion: 1, markdownMenuVersion: 1, nativePasteVersion: 1, clipboardImageVersion: 1, resourceVersion: 1, serverProjectVersion: 1, recoveryVersion: 1, dropVersion: 1, pathPickerVersion: 1, pathOpenVersion: 1, pathCheckVersion: 1, storeUpdateProtocol: 1, attachmentOpenVersion: 1, localFilePathsVersion: 1, browserOpenVersion: 1, downloadVersion: 1, entryWindowVersion: 1, userSettingsVersion: 1, fileIconsVersion: 1 }, 'http://127.0.0.1:3000']]);
  assert.equal(sent.shift().type, 'workflow-drop-target');
  assert.equal(sent.shift().type, 'workflow-frame-ready');
  const data = { type: 'workflow-trace', version: 1, kind: 'open' };
  listeners.message({ source: {}, origin: 'http://127.0.0.1:3000', data });
  listeners.message({ source: child, origin: 'http://foreign', data });
  listeners.message({ source: child, origin: 'http://127.0.0.1:3000', data: { ...data, version: 2 } });
  assert.equal(sent.length, 0);
  listeners.message({ source: child, origin: 'http://127.0.0.1:3000', data }); assert.equal(sent.length, 1);
  const account = { type: 'workflow-account', version: 1 };
  listeners.message({ source: {}, origin: 'http://127.0.0.1:3000', data: account });
  listeners.message({ source: child, origin: 'http://foreign', data: account });
  listeners.message({ source: child, origin: 'http://127.0.0.1:3000', data: { ...account, version: 2 } });
  assert.equal(sent.length, 1);
  listeners.message({ source: child, origin: 'http://127.0.0.1:3000', data: account });
  assert.equal(sent.length, 2); assert.equal(sent[1].type, 'workflow-account');
  const clipboard = { type: 'workflow-clipboard', version: 1, command: 'writeText', requestId: 'copy-1', text: 'native' };
  listeners.message({ source: {}, origin: 'http://127.0.0.1:3000', data: clipboard });
  listeners.message({ source: child, origin: 'http://foreign', data: clipboard });
  listeners.message({ source: child, origin: 'http://127.0.0.1:3000', data: { ...clipboard, version: 2 } });
  assert.equal(sent.length, 2);
  listeners.message({ source: child, origin: 'http://127.0.0.1:3000', data: clipboard });
  assert.equal(sent.length, 3); assert.equal(sent[2].requestId, 'copy-1');
  const reply = { type: 'workflow-host', clipboard: { version: 1, requestId: 'copy-1', ok: true } };
  listeners.message({ source: {}, data: reply });
  assert.equal(frameMessages.at(-1)[0], reply); assert.equal(frameMessages.at(-1)[1], 'http://127.0.0.1:3000');
  const resource = { type: 'workflow-resource', version: 1, request: { type: 'resource', cardId: 'saved-card', action: 'window' } };
  listeners.message({ source: child, origin: 'http://foreign', data: resource });
  assert.equal(sent.length, 3);
  listeners.message({ source: child, origin: 'http://127.0.0.1:3000', data: resource });
  assert.equal(sent.length, 4); assert.equal(sent[3].request.cardId, 'saved-card');
  const recovery = { type: 'workflow-reconnect', version: 1, requestId: 'retry-1' };
  listeners.message({ source: {}, origin: 'http://127.0.0.1:3000', data: recovery });
  listeners.message({ source: child, origin: 'http://foreign', data: recovery });
  assert.equal(sent.length, 4);
  listeners.message({ source: child, origin: 'http://127.0.0.1:3000', data: recovery });
  assert.equal(sent.pop(), recovery);
  const picker = { type: 'workflow-path-picker', version: 1, kind: 'folders', requestId: 'picker-1', target: 'conversation:2' };
  const beforePicker = sent.length;
  listeners.message({ source: {}, origin: 'http://127.0.0.1:3000', data: picker });
  listeners.message({ source: child, origin: 'http://foreign', data: picker });
  listeners.message({ source: child, origin: 'http://127.0.0.1:3000', data: { ...picker, version: 2 } });
  assert.equal(sent.length, beforePicker);
  listeners.message({ source: child, origin: 'http://127.0.0.1:3000', data: picker });
  assert.equal(sent.pop(), picker);
  const pathOpen = { type: 'workflow-path-open', version: 1, requestId: 'open-1', path: './src/a b.ts', line: 12, column: 3 };
  const beforeOpen = sent.length;
  listeners.message({ source: {}, origin: 'http://127.0.0.1:3000', data: pathOpen });
  listeners.message({ source: child, origin: 'http://foreign', data: pathOpen });
  listeners.message({ source: child, origin: 'http://127.0.0.1:3000', data: { ...pathOpen, version: 2 } });
  assert.equal(sent.length, beforeOpen);
  listeners.message({ source: child, origin: 'http://127.0.0.1:3000', data: pathOpen });
  assert.equal(sent.pop(), pathOpen);
  const settings = { type: 'workflow-user-settings', version: 1, key: 'agent.permissionPolicy' };
  const beforeSettings = sent.length;
  listeners.message({ source: {}, origin: 'http://127.0.0.1:3000', data: settings });
  listeners.message({ source: child, origin: 'http://foreign', data: settings });
  listeners.message({ source: child, origin: 'http://127.0.0.1:3000', data: { ...settings, version: 2 } });
  assert.equal(sent.length, beforeSettings);
  listeners.message({ source: child, origin: 'http://127.0.0.1:3000', data: settings }); assert.equal(sent.pop(), settings);
  const fileIcons = { type: 'workflow-file-icons', version: 1, requestId: 'icons-1', files: [{ path: '/src/index.ts', kind: 'file' }] };
  const beforeIcons = sent.length;
  listeners.message({ source: {}, origin: 'http://127.0.0.1:3000', data: fileIcons });
  listeners.message({ source: child, origin: 'http://foreign', data: fileIcons });
  listeners.message({ source: child, origin: 'http://127.0.0.1:3000', data: { ...fileIcons, version: 2 } });
  assert.equal(sent.length, beforeIcons);
  listeners.message({ source: child, origin: 'http://127.0.0.1:3000', data: fileIcons });
  assert.equal(sent.pop(), fileIcons);
  const dropTarget = { type: 'workflow-drop-target', version: 1, target: 'conversation:2' };
  listeners.message({ source: {}, origin: 'http://127.0.0.1:3000', data: dropTarget });
  listeners.message({ source: child, origin: 'http://foreign', data: dropTarget });
  assert.equal(sent.length, 4);
  listeners.message({ source: child, origin: 'http://127.0.0.1:3000', data: dropTarget });
  assert.equal(sent.pop(), dropTarget);
  const edit = detail => { let prevented = false; listeners['vscode-webview-exec-command']({ detail, preventDefault: () => { prevented = true; } }); return prevented; };
  assert.equal(edit('paste'), false);
  const capability = { type: 'workflow-edit', version: 1 };
  listeners.message({ source: {}, origin: 'http://127.0.0.1:3000', data: capability });
  listeners.message({ source: child, origin: 'http://foreign', data: capability });
  assert.equal(edit('paste'), false);
  listeners.message({ source: child, origin: 'http://127.0.0.1:3000', data: capability });
  document.activeElement = undefined;
  assert.equal(edit('paste'), false);
  document.activeElement = frame;
  assert.equal(edit('insertHTML'), false);
  for (const command of ['paste', 'copy', 'cut', 'selectAll', 'undo', 'redo']) {
    assert.equal(edit(command), true);
    assert.deepEqual(JSON.parse(JSON.stringify(frameMessages.at(-1))), [{ type: 'workflow-host', editCommand: command }, 'http://127.0.0.1:3000']);
  }
  const nativeClipboard = { text: 'native text', image: new Uint8Array([1, 2, 3]) };
  assert.equal(edit({ command: 'paste', clipboard: nativeClipboard }), true);
  assert.equal(frameMessages.at(-1)[0].clipboardData, nativeClipboard);
  assert.equal(edit({ command: 'copy' }), true);
  assert.deepEqual(JSON.parse(JSON.stringify(frameMessages.at(-1)[0])), { type: 'workflow-host', editCommand: 'copy' });
  listeners.message({ source: child, origin: 'http://127.0.0.1:3000', data: { ...capability, command: 'paste' } });
  assert.deepEqual(JSON.parse(JSON.stringify(contextMenus.shift())), { type: 'vscode-webview-paste', bubbles: true });
  const context = (source, origin, data = {}) => listeners.message({ source, origin, data: { type: 'workflow-contextmenu', version: 1, x: 40, y: 50, editable: true, selection: false, ...data } });
  context({}, 'http://127.0.0.1:3000'); context(child, 'http://foreign');
  context(child, 'http://127.0.0.1:3000', { x: '40' }); context(child, 'http://127.0.0.1:3000', { x: 401 });
  document.activeElement = undefined; context(child, 'http://127.0.0.1:3000'); document.activeElement = frame;
  assert.equal(contextMenus.length, 0);
  context(child, 'http://127.0.0.1:3000');
  assert.deepEqual(frameContext, { preventDefaultContextMenuItems: false, studioFrameSelection: false });
  assert.deepEqual(JSON.parse(JSON.stringify(contextMenus)), [{ type: 'contextmenu', bubbles: true, cancelable: true, clientX: 50, clientY: 70 }]);
  context(child, 'http://127.0.0.1:3000', { editable: false, selection: false }); assert.equal(contextMenus.length, 1);
  context(child, 'http://127.0.0.1:3000', { editable: 'true', selection: 'true' }); assert.equal(contextMenus.length, 1);
  context(child, 'http://127.0.0.1:3000', { editable: false, selection: true });
  assert.deepEqual(frameContext, { preventDefaultContextMenuItems: true, studioFrameSelection: true }); contextMenus.pop();
  document.activeElement = undefined; assert.equal(edit({ command: 'paste', clipboard: nativeClipboard }), true);
  assert.equal(frameMessages.at(-1)[0].restoreFocus, true); assert.equal(edit('paste'), false);
  document.activeElement = frame;
  const origin = 'http://127.0.0.1:3000', requestId = '9ab313ce-401c-4503-97e7-3732b72ded40';
  const markdown = { x: 100, y: 110, actions: ['openLink', 'copyLink', 'copy', 'selectAll'], requestId };
  const run = (action, request, menu = 'menu-1', source = null) => listeners.message({ source, origin,
    data: { type: 'studio-context-action', action, menu, request } });
  context(child, origin, { markdown: { ...markdown, actions: ['delete'] } });
  context(child, origin, { markdown: { ...markdown, requestId: '' } });
  context(child, origin, { markdown: { ...markdown, x: -1 } });
  context(child, 'http://foreign', { markdown });
  assert.equal(contextMenus.length, 1);
  context(child, origin, { markdown });
  assert.deepEqual(frameContext, { preventDefaultContextMenuItems: true, studioContextMenu: 'menu-1', studioContextRequest: 1,
    studioContextAction_openLink: true, studioContextAction_copyLink: true, studioContextAction_copy: true, studioContextAction_selectAll: true });
  assert.equal(contextMenus.at(-1).clientX, 110); assert.equal(contextMenus.at(-1).clientY, 130);
  context(child, origin, { markdown });
  const before = frameMessages.length;
  run('openLink', 1); run('openLink', 2, 'other'); run('openLink', 2, 'menu-1', child); run('copyPath', 2);
  assert.equal(frameMessages.length, before);
  run('copyLink', 2); run('copyLink', 2);
  assert.equal(frameMessages.length, before + 1);
  assert.deepEqual(JSON.parse(JSON.stringify(frameMessages.at(-1))), [{ type: 'workflow-host', markdownAction: { requestId, action: 'copyLink' } }, origin]);
  context(child, origin, { markdown }); contextMenus.splice(1);
  listeners.load(); assert.equal(edit('paste'), false);
  run('openLink', 3);
  assert.equal(frameMessages.at(-1)[0].markdownAction, undefined);
  context(child, 'http://127.0.0.1:3000'); assert.equal(contextMenus.length, 1);
});
