import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { register } from 'tsx/esm/api';
register();
const { remoteWorkbench } = await import('../extensions/studio-workstation/src/remote-workbench.ts');
const { registerRemoteProjectLibrary } = await import('../extensions/studio-workstation/src/remote-project-library.ts');

const id = randomUUID(), task = randomUUID(), issuer = 'https://console.example.test';
const link = issuer + '/remote-projects/' + id, origin = 'https://' + id + '-0123.preview.example.test';
const project = { id, link, name: 'Shared', entryTypes: ['bot'], entries: [{ type: 'bot', entryId: 'agent' }] };
const target = { owner: 'first', uri: link, projectId: id, entryId: 'agent' };

function fixture() {
  let projects = [project], owner = 'first', changed;
  const disposable = { dispose() {} };
  const commands = new Map();
  const vscode = { env: { language: 'zh-cn' }, window: { onDidChangeActiveColorTheme: () => disposable },
    commands: { registerCommand(name, callback) { commands.set(name, callback); return disposable; } } };
  const account = { workspace: () => ({ owner, readRemoteProjects: () => projects, updateRemoteProjects: edit => { projects = edit(projects); } }),
    getConnection: () => ({ serverUrl: issuer, accessToken: 'test-session' }), onDidChange(callback) { changed = callback; return disposable; } };
  const workbench = remoteWorkbench(vscode, account, () => 'dark');
  return { vscode, account, workbench, commands, switchOwner() { owner = 'second'; changed?.(); } };
}

test('old imports acquire real entries without silently importing other shared projects', async t => {
  const f = fixture();
  f.account.workspace().updateRemoteProjects(() => [{ ...project, entries: undefined }]);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ errCode: 0, data: [project, { ...project, id: randomUUID() }] }));
  registerRemoteProjectLibrary({ subscriptions: [] }, f.vscode, f.account);
  const { projects } = await f.commands.get('studio.internalListRemoteLibraryProjects')();
  assert.equal(projects.length, 1);
  assert.equal(projects[0].entries[0].entryId, 'agent');
  assert.deepEqual(f.account.workspace().readRemoteProjects(), [project]);
});

test('task list enforces account, link, registration, entry and kind before and after remote reads', async t => {
  const f = fixture();
  let release;
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, issuer + '/api/remote-projects/' + id + '/workbench/agent');
    if (release) await new Promise(resolve => { release = resolve; });
    return Response.json({ errCode: 0, data: [
      { id: task, title: 'Running', status: 'running', updatedAt: 9, pinnedAt: 0, workdir: '/secret', executingUri: 'file:///secret' },
      { id: randomUUID(), title: 'Pinned', updatedAt: 1, pinnedAt: 2 }, { id: 'bad', title: 'invalid' },
    ] });
  });
  for (const bad of [{ owner: 'other' }, { projectId: randomUUID() }, { uri: 'file:///secret' }, { entryId: 'alt' }]) {
    assert.equal(await f.workbench.list('bot', { ...target, ...bad }), undefined);
  }
  assert.equal(await f.workbench.list('workflow', target), undefined);
  assert.equal(fetch.mock.callCount(), 0);
  const { sessions } = await f.workbench.list('bot', target);
  assert.deepEqual(sessions.map(item => item.title), ['Pinned', 'Running']);
  assert.equal(sessions[1].status, 'running');
  assert.ok(!JSON.stringify(sessions).includes('secret'));
  release = true;
  const pending = f.workbench.list('bot', target);
  f.switchOwner(); release();
  assert.equal(await pending, undefined);
});

test('remote boards exchange only their own lifecycle phase and the stop action', async t => {
  const f = fixture(), lifetime = new AbortController(), view = { webview: {} };
  f.account.workspace().updateRemoteProjects(() => [{ ...project, entries: [{ type: 'kanban', entryId: 'board' }] }]);
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body), { workbench: { kind: 'kanban', entryId: 'board' } });
    return Response.json({ errCode: 0, data: { url: origin + '/_connect?ticket=board' } });
  });
  assert.equal(await f.workbench.mount('kanban', { ...target, entryId: 'board' }, view, lifetime.signal, () => {}), true);
  const received = [], sent = [];
  const { window } = new JSDOM(view.webview.html, { url: 'https://wrapper.example.test/', runScripts: 'dangerously',
    beforeParse(window) { window.acquireVsCodeApi = () => ({ postMessage: data => received.push(JSON.parse(JSON.stringify(data))) }); } });
  try {
    const frame = window.document.querySelector('iframe');
    frame.contentWindow.postMessage = (data, to) => { assert.equal(to, origin); sent.push(JSON.parse(JSON.stringify(data))); };
    const post = (data, source = frame.contentWindow, from = origin) => window.dispatchEvent(new window.MessageEvent('message', { source, origin: from, data }));
    const phase = { type: 'workflow-kanban', version: 1, phase: 'running', configuration: 'private' };
    const stop = { type: 'workflow-host', stopKanban: true, path: 'private' };
    post(stop, window, issuer);
    post(phase, window); post(phase, frame.contentWindow, issuer);
    post({ ...phase, phase: 'unknown' }); post({ ...phase, type: 'workflow-path-picker' });
    assert.deepEqual([received, sent], [[], []]);
    frame.dispatchEvent(new window.Event('load'));
    post(phase);
    post(stop, window, window.origin);
    assert.deepEqual(received, [{ type: 'workflow-frame-ready' }, { type: 'workflow-kanban', phase: 'running' }]);
    assert.deepEqual(sent.at(-1), { type: 'workflow-host', stopKanban: true });
  } finally { window.close(); lifetime.abort(); }
});

test('a ticket mounts exactly the selected task and bridges only validated workbench messages', async t => {
  const f = fixture(), lifetime = new AbortController();
  const view = { webview: {} };
  let closed = false;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, issuer + '/api/remote-projects/' + id + '/open');
    assert.deepEqual(JSON.parse(init.body), { workbench: { kind: 'bot', entryId: 'agent', taskId: task } });
    return Response.json({ errCode: 0, data: { url: origin + '/_connect?ticket=example' } });
  });
  assert.equal(await f.workbench.mount('bot', { ...target, conversationId: task }, view, lifetime.signal, () => { closed = true; }), true);
  assert.deepEqual(view.webview.options, { enableScripts: true, localResourceRoots: [] });
  assert.doesNotMatch(view.webview.html, /test-session/);
  const received = [], sent = [];
  const dom = new JSDOM(view.webview.html, { url: 'https://wrapper.example.test/', runScripts: 'dangerously',
    beforeParse(window) { window.acquireVsCodeApi = () => ({ postMessage: data => received.push(JSON.parse(JSON.stringify(data))) }); } });
  try {
    const { window } = dom, frame = window.document.querySelector('iframe');
    assert.equal(new URL(frame.src).searchParams.get('projectLocale'), 'zh-CN');
    frame.contentWindow.postMessage = (data, to) => { assert.equal(to, origin); sent.push(JSON.parse(JSON.stringify(data))); };
    const post = (data, source = frame.contentWindow, from = origin) => window.dispatchEvent(new window.MessageEvent('message', { source, origin: from, data }));
    const selected = { type: 'workflow-bot-chat', version: 1, id: task, busy: true, messages: ['private'] };
    post(selected, window); post(selected, frame.contentWindow, issuer); post({ ...selected, id: 'bad' });
    post({ type: 'workflow-window-drag', version: 1 }); post({ type: 'workflow-path-picker', version: 1 });
    assert.deepEqual(received, []);
    post(selected);
    assert.deepEqual(received, [{ type: 'workflow-frame-ready' }, { type: 'workflow-bot-chat', version: 1, id: task, busy: true }]);
    const flush = { action: 'flush', requestId: randomUUID() };
    post({ type: 'workflow-host', botChat: { action: 'delete', id: task } }, window, window.origin);
    post({ type: 'workflow-host', botChat: { ...flush, token: 'private' } }, window, window.origin);
    assert.deepEqual(sent, [{ type: 'workflow-host', botChat: flush }]);
    post({ ...selected, flushed: flush.requestId });
    assert.equal(received.at(-1).flushed, flush.requestId);
    for (const action of ['open', 'new']) {
      const requestId = randomUUID();
      post({ type: 'workflow-host', botChat: { action, id: task, requestId, draft: 'private' } }, window, window.origin);
      assert.equal(sent.at(-1).botChat.requestId, requestId);
      assert.ok(!('draft' in sent.at(-1).botChat));
      post({ ...selected, selectionRequestId: requestId, unsaved: true, draft: 'private' });
      assert.deepEqual(received.at(-1), { type: selected.type, version: 1, id: task, busy: true, selectionRequestId: requestId, unsaved: true });
    }
    post({ ...selected, selectionRequestId: 'invalid', unsaved: 'private' });
    assert.deepEqual(received.at(-1), { type: selected.type, version: 1, id: task, busy: true });
    f.switchOwner();
    assert.ok(closed);
  } finally { lifetime.abort(); dom.window.close(); }
});

test('transient task errors allow the last list, but an authorization loss must purge it', async t => {
  const { workbench } = fixture();
  let status;
  t.mock.method(globalThis, 'fetch', async () => {
    if (!status) throw new TypeError('Network error');
    return Response.json({}, { status });
  });
  for (status of [0, 408, 429, 502, 503, 504, 401, 403, 404]) {
    const result = await workbench.list('bot', target);
    assert.equal(result.unavailable, true);
    assert.equal(result.offline, status === 503);
    assert.equal(result.retryable, ![401, 403, 404].includes(status));
  }
});

test('multi-entry history queues per account and host and rechecks queued access', async t => {
  const f = fixture();
  const entries = ['a', 'b', 'c', 'd'].map(entryId => ({ type: 'bot', entryId }));
  f.account.workspace().updateRemoteProjects(() => [{ ...project, entries }]);
  const called = [], pending = [];
  t.mock.method(globalThis, 'fetch', url => {
    called.push(url.split('/').at(-1));
    return new Promise(resolve => pending.push(() => resolve(Response.json({ errCode: 0, data: [] }))));
  });
  const reads = entries.map(entry => f.workbench.list('bot', { ...target, entryId: entry.entryId }));
  assert.deepEqual(called, ['a', 'b']);
  pending.shift()();
  assert.deepEqual(await reads[0], { sessions: [] });
  assert.deepEqual(called, ['a', 'b', 'c']);
  f.switchOwner();
  pending.forEach(finish => finish());
  assert.deepEqual(await Promise.all(reads.slice(1)), [undefined, undefined, undefined]);
  assert.deepEqual(called, ['a', 'b', 'c']);
});
