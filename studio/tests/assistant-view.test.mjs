import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const compiled = await build({ stdin: { resolveDir: process.cwd(), contents: `
  export { AssistantViewProvider } from './extensions/studio-workstation/src/assistant-view';
  export { configureLocalization } from './extensions/studio-workstation/src/localization';
` }, bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false });
const folder = path => ({ uri: { scheme: 'file', fsPath: path, toString: () => `file://${path}` }, name: path });
const descriptor = () => ({ id: 'a3aca697-b086-459b-84e4-d357ad2d9fb2', folderPath: '/assistant/app', name: 'steamharness assistant', projectType: 'bot',
  entrypoints: [], fields: [{ name: 'model', defaultValue: 'assistant-model' }], tools: [{ name: 'read' }, { name: 'skill' }],
  assistant: { standalone: true, workdir: '/assistant/workspace', roots: [{ uri: 'file:///assistant/workspace', folderPath: '/assistant/workspace', name: 'Assistant' }] },
});

function fixture(t, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const commands = new Map();
  const disposable = { dispose() {} };
  const events = {};
  const receivers = new Set(), disposals = new Set();
  events.message = message => Promise.all([...receivers].map(receive => receive(message)));
  events.dispose = () => { for (const dispose of [...disposals]) { dispose(); } };
  const inspections = [], projects = [], sessions = [], messages = [], executions = [], output = [];
  const uri = folder('/extension').uri;
  const vscode = {
    env: { language: options.language ?? 'en' },
    Uri: { joinPath: (root, ...parts) => ({ toString: () => `${root.toString()}/${parts.join('/')}` }) },
    commands: { registerCommand: (name, callback) => { commands.set(name, callback); return disposable; }, executeCommand: async (...args) => { executions.push(args); return options.executeCommand?.(...args); } },
    workspace: { workspaceFolders: options.folders ?? [folder('/workspace')], isTrusted: options.trusted ?? true,
      getWorkspaceFolder: uri => vscode.workspace.workspaceFolders.filter(folder => String(uri).startsWith(`${folder.uri}/`)).sort((a, b) => b.uri.fsPath.length - a.uri.fsPath.length)[0],
      onDidChangeWorkspaceFolders: callback => { events.folders = callback; return disposable; },
      onDidGrantWorkspaceTrust: callback => { events.trust = callback; return disposable; },
      onDidChangeConfiguration: callback => { events.configuration = callback; return disposable; },
    },
    window: { registerWebviewViewProvider: () => disposable, onDidChangeActiveTextEditor: callback => { events.editor = callback; return disposable; } },
  };
  const module = { exports: {} };
  runInNewContext(compiled.outputFiles[0].text, { module, exports: module.exports, require: name => name === 'vscode' ? vscode : require(name), crypto: globalThis.crypto, AbortController, setTimeout, clearTimeout });
  module.exports.configureLocalization(options.bundle ?? {}, vscode.env.language);
  const runtime = { available: options.available ?? true,
    inspect: async () => { throw new Error('The workspace executor must not be used as the assistant.'); },
    inspectAssistant: async (...args) => { inspections.push(args); return options.inspect ? options.inspect(...args) : { projects: [descriptor()], errors: [] }; },
  };
  const provider = new module.exports.AssistantViewProvider({ subscriptions: [], extensionUri: uri }, runtime, { appendLine: line => output.push(line) }, async (project, view, signal) => {
    projects.push(project);
    await options.open?.(project, view, signal);
    let finish;
    const closed = new Promise(resolve => { finish = resolve; });
    const session = { closed, finish, openConversation: (id, turn) => messages.push({ id, turn }), disposed: false, dispose: async () => { session.disposed = true; await options.close?.(); finish(); } };
    sessions.push(session);
    return session;
  }, options.register ?? true, [], options.register ?? true, options.workbench);
  t.after(() => provider.dispose());
  const view = { webview: { options: {}, cspSource: 'https://test.vscode-webview.net', asWebviewUri: uri => uri,
    onDidReceiveMessage: callback => { receivers.add(callback); return { dispose: () => receivers.delete(callback) }; }, postMessage: async message => { messages.push(message); } },
    onDidDispose: callback => { disposals.add(callback); return { dispose: () => disposals.delete(callback) }; }, show() {},
  };
  const flushEditor = async () => {
    t.mock.timers.tick(150);
    await new Promise(resolve => setImmediate(resolve));
  };
  return { provider, view, vscode, events, commands, inspections, projects, sessions, messages, executions, output, flushEditor };
}

for (const register of [true, false]) {
  test(`${register ? 'sidebar' : 'tool'} assistant opens user permissions independently of its conversation lifecycle`, async t => {
    const f = fixture(t, { register });
    await f.provider.resolveWebviewView(f.view);
    const openPermissions = { type: 'workflow-user-settings', version: 1, key: 'agent.permissionPolicy' };
    await f.events.message(openPermissions);
    assert.deepEqual(JSON.parse(JSON.stringify(f.executions)), [['studio.openSettings', { section: 'permissions', target: 'user' }]]);
    f.sessions[0].finish(); await f.sessions[0].closed;
    await f.events.message(openPermissions);
    assert.equal(f.executions.length, 2, 'An exited conversation must not disable the settings shortcut.');
    for (const message of [undefined, {}, { ...openPermissions, type: 'other' }, { ...openPermissions, version: 2 }, { ...openPermissions, key: 'arbitrary.command' }]) {
      await f.events.message(message);
    }
    assert.equal(f.executions.length, 2);
    f.events.dispose();
    await f.events.message(openPermissions);
    assert.equal(f.executions.length, 2, 'Disposed assistant views must release their message handler.');
  });
}

test('permission navigation failures are reported without breaking the assistant', async t => {
  const f = fixture(t, { executeCommand: () => { throw new Error('Settings unavailable'); } });
  await f.provider.resolveWebviewView(f.view);
  await f.events.message({ type: 'workflow-user-settings', version: 1, key: 'agent.permissionPolicy' });
  assert.deepEqual(f.output, ['User settings: Error: Settings unavailable']);
  assert.equal(f.sessions[0].disposed, false);
});

test('the assistant loads its own executor, parameters and skills without inspecting the workspace', async t => {
  const { provider, view, inspections, projects, executions } = fixture(t);
  await provider.resolveWebviewView(view);
  assert.equal(inspections[0][0].folderPath, '/workspace');
  assert.equal(inspections[0][1].length, 1);
  assert.equal(projects[0].folderPath, '/assistant/app');
  assert.equal(projects[0].uri, 'studio-assistant:%2Fworkspace');
  assert.equal(projects[0].assistant.workdir, '/workspace');
  assert.equal(projects[0].fields[0].defaultValue, 'assistant-model');
  assert.ok(projects[0].tools.some(tool => tool.name === 'skill'));
  assert.equal(view.description, '/workspace');
  assert.equal(executions.length, 0);
});

test('active files select their workspace root and switching stops the old assistant before rebinding', async t => {
  let save;
  const { provider, view, vscode, events, inspections, projects, sessions, flushEditor } = fixture(t, {
    folders: [folder('/workspace'), folder('/other-project')], close: () => new Promise(resolve => { save = resolve; }),
  });
  await provider.resolveWebviewView(view);
  vscode.window.activeTextEditor = { document: { uri: 'file:///other-project/index.ts' } };
  events.editor();
  await flushEditor();
  assert.equal(sessions[0].disposed, true);
  assert.equal(inspections.length, 1);
  save(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(projects[1].assistant.workdir, '/other-project');
  assert.equal(projects[1].assistant.roots[0].folderPath, '/other-project');
  assert.equal(projects[1].assistant.roots[1].folderPath, '/workspace');
  assert.notEqual(projects[1].uri, projects[0].uri);
  vscode.window.activeTextEditor = undefined; events.editor(); await flushEditor();
  assert.equal(sessions.length, 2, 'Focusing the assistant must retain the current folder.');
  vscode.window.activeTextEditor = { document: { uri: 'file:///unopened/index.ts' } }; events.editor(); await flushEditor();
  assert.equal(sessions.length, 2, 'A file outside the workspace must not change scope.');
});

test('an assistant panel pins its own workspace folder while the IDE assistant can follow active files', async t => {
  const f = fixture(t, { register: false, folders: [folder('/workspace'), folder('/other-project')] });
  await f.provider.resolveWebviewView(f.view);
  f.vscode.window.activeTextEditor = { document: { uri: 'file:///other-project/index.ts' } };
  f.events.editor(); await f.flushEditor();
  assert.equal(f.sessions.length, 1); assert.equal(f.sessions[0].disposed, false);
  assert.equal(f.projects[0].assistant.workdir, '/workspace');
  assert.equal(f.commands.has('studio.newAssistantConversation'), false);
  f.vscode.workspace.workspaceFolders = [folder('/other-project')];
  await f.events.folders();
  assert.equal(f.sessions[0].disposed, true); assert.equal(f.projects.at(-1).assistant.workdir, '/other-project');
});

test('workbench assistant pins the tool folder independently of the active editor', async t => {
  const target = { uri: 'file:///files', name: 'files', folderPath: '/files' };
  const project = { ...descriptor(), assistant: { standalone: true, workdir: '/files', roots: [target] } };
  const f = fixture(t, { register: false, workbench: { folder: target }, folders: [], inspect: () => ({ projects: [project], errors: [] }) });
  await f.provider.resolveWebviewView(f.view);
  assert.equal(f.inspections[0][3], 'workbench');
  assert.equal(f.inspections[0][0], target);
  assert.equal(f.projects[0], project);
  assert.equal(f.projects[0].assistant.workdir, target.folderPath);
  assert.equal(f.projects[0].assistant.roots.length, 1);
  assert.equal(f.view.description, 'files');
  f.vscode.workspace.workspaceFolders.push(folder('/elsewhere'));
  await f.events.folders();
  assert.equal(f.inspections.length, 1);
});

test('the workbench can open an independent assistant without an editor or a selected folder', async t => {
  const f = fixture(t, { register: false, workbench: {}, folders: [] });
  await f.provider.resolveWebviewView(f.view);
  assert.equal(f.inspections[0][0], undefined);
  assert.equal(f.inspections[0][1].length, 0);
  assert.equal(f.inspections[0][3], 'workbench');
  assert.equal(f.sessions.length, 1);
  assert.doesNotMatch(f.view.webview.html, /Open a folder/);
});

test('removing workspace folders stops the assistant and empty workspaces offer Open Folder', async t => {
  const { provider, view, vscode, events, executions, inspections, sessions } = fixture(t);
  await provider.resolveWebviewView(view);
  vscode.workspace.workspaceFolders = [];
  await events.folders();
  assert.equal(inspections.length, 1);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].disposed, true);
  assert.match(view.webview.html, /Open a folder/);
  events.message({ type: 'assistant-open-folder' });
  assert.equal(executions.at(-1)[0], 'studio.openFolder');
});

test('adding a linked root rebinds the scope and a nested active file chooses the deepest root', async t => {
  const { provider, view, vscode, events, projects, sessions, flushEditor } = fixture(t);
  await provider.resolveWebviewView(view);
  vscode.workspace.workspaceFolders.push(folder('/workspace/nested'));
  vscode.window.activeTextEditor = { document: { uri: 'file:///workspace/nested/index.ts' } };
  await events.folders();
  assert.equal(sessions[0].disposed, true);
  assert.equal(projects[1].assistant.workdir, '/workspace/nested');
  assert.equal(projects[1].assistant.roots.length, 2);
  vscode.window.activeTextEditor = { document: { uri: 'file:///workspace/index.ts' } }; events.editor(); await flushEditor();
  assert.equal(projects[2].assistant.workdir, '/workspace');
  assert.equal(projects[2].uri, projects[0].uri, 'Returning to a folder must restore its history identity.');
});

test('disposing the view during inspection never opens an orphan assistant', async t => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const { provider, view, events, projects, inspections } = fixture(t, { inspect: () => pending });
  const binding = provider.resolveWebviewView(view);
  await new Promise(resolve => setImmediate(resolve));
  events.dispose();
  finish({ projects: [descriptor()], errors: [] });
  await binding;
  assert.equal(projects.length, 0);
  assert.equal(inspections[0][2]?.aborted, true);
});

for (const [language, label] of [['en', 'Starting steamharness assistant...'], ['zh-cn', '正在启动 steamharness 助手...']]) {
  test(`the new steamharness assistant shows startup in ${language} and mounts once despite same-folder editor events`, async t => {
    const bundle = JSON.parse(await readFile(new URL(`../extensions/studio-workstation/l10n/bundle.l10n${language === 'en' ? '' : '.zh-cn'}.json`, import.meta.url), 'utf8'));
    const inspection = Promise.withResolvers(), startup = Promise.withResolvers();
    const f = fixture(t, { language, bundle, inspect: () => inspection.promise,
      open: async (_project, view, signal) => { await startup.promise; signal.throwIfAborted(); view.webview.html = '<main>Assistant ready</main>'; },
    });
    const binding = f.provider.resolveWebviewView(f.view);
    assert.ok(f.view.webview.html?.includes(`<p id="assistant-status">${label}</p>`), 'The view must not be blank while the assistant runtime is being prepared.');
    assert.match(f.view.webview.html, /role="status"[^>]+aria-busy="true"/);
    await new Promise(resolve => setImmediate(resolve));
    f.vscode.window.activeTextEditor = { document: { uri: 'file:///workspace/index.ts' } };
    f.events.editor(); await f.flushEditor();
    assert.equal(f.inspections.length, 1);
    assert.equal(f.inspections[0][2].aborted, false);
    inspection.resolve({ projects: [descriptor()], errors: [] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.projects.length, 1);
    assert.ok(f.view.webview.html.includes(label), 'The status remains until the conversation is mounted.');
    // Opening the setup log moves editor focus outside the project but does not change the assistant's scope.
    f.vscode.window.activeTextEditor = { document: { uri: 'file:///studio/project-setup/installation.log' } };
    f.events.editor();
    const reopened = f.commands.get('studio.openAssistant')();
    await f.flushEditor();
    startup.resolve();
    await Promise.all([binding, reopened]);
    assert.equal(f.view.webview.html, '<main>Assistant ready</main>');
    assert.equal(f.inspections.length, 1);
    assert.equal(f.sessions.length, 1);
    assert.equal(f.sessions[0].disposed, false);
  });
}

test('missing assistant dependencies show retry without asking to select another project', async t => {
  let installed = false;
  const { provider, view, events, projects } = fixture(t, { inspect: () => installed ? { projects: [descriptor()], errors: [] } : { projects: [], errors: ['Install @steamharness/cli for <assistant>.'] } });
  await provider.resolveWebviewView(view);
  assert.equal(projects.length, 0);
  assert.match(view.webview.html, /&lt;assistant&gt;/);
  assert.match(view.webview.html, /assistant-retry/);
  assert.doesNotMatch(view.webview.html, /assistant-settings|assistantProjectPath/);
  installed = true;
  events.message({ type: 'assistant-retry' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(projects[0].assistant.workdir, '/workspace');
});

test('retry immediately reports progress, ignores duplicates, shows failures and can succeed on the next attempt', async t => {
  let attempt = 0, rejectRetry;
  const f = fixture(t, {
    inspect: () => {
      attempt++;
      if (attempt === 1) { throw new Error('Initial startup failed'); }
      if (attempt === 2) { return new Promise((_resolve, reject) => { rejectRetry = reject; }); }
      return { projects: [descriptor()], errors: [] };
    },
    open: (_project, view) => { view.webview.html = '<main>Assistant ready</main>'; },
  });
  await f.provider.resolveWebviewView(f.view);
  const retry = f.events.message({ type: 'assistant-retry' });
  assert.match(f.view.webview.html, /Retrying steamharness assistant\.\.\./);
  assert.match(f.view.webview.html, /<button[^>]*aria-busy="true"[^>]* disabled/);
  await new Promise(resolve => setImmediate(resolve));
  await f.events.message({ type: 'assistant-retry' });
  assert.equal(attempt, 2, 'A duplicate click must not start another inspection.');
  rejectRetry(new Error('Tool initialization failed <again>'));
  await retry;
  assert.match(f.view.webview.html, /steamharness assistant retry failed/);
  assert.match(f.view.webview.html, /Tool initialization failed &lt;again&gt;/);
  assert.doesNotMatch(f.view.webview.html.match(/<button[^>]*>/)[0], /disabled/);
  await f.events.message({ type: 'assistant-retry' });
  assert.equal(f.view.webview.html, '<main>Assistant ready</main>');
  assert.equal(f.sessions.length, 1);
});

test('a stale retry failure cannot replace the state of a changed workspace', async t => {
  let attempt = 0, rejectRetry;
  const f = fixture(t, { inspect: () => {
    if (++attempt === 1) { throw new Error('Initial startup failed'); }
    return new Promise((_resolve, reject) => { rejectRetry = reject; });
  } });
  await f.provider.resolveWebviewView(f.view);
  const retry = f.events.message({ type: 'assistant-retry' });
  await new Promise(resolve => setImmediate(resolve));
  f.vscode.workspace.workspaceFolders = [];
  const changed = f.events.folders();
  rejectRetry(new Error('Stale retry failure'));
  await Promise.all([retry, changed]);
  assert.match(f.view.webview.html, /Open a folder/);
  assert.doesNotMatch(f.view.webview.html, /Stale retry failure|steamharness assistant retry failed/);
  assert.equal(f.projects.length, 0);
});

test('the opened project cannot impersonate the dedicated assistant', async t => {
  const { provider, view, projects } = fixture(t, { inspect: () => ({ projects: [{ ...descriptor(), id: 'build-in-pi' }], errors: [] }) });
  await provider.resolveWebviewView(view);
  assert.equal(projects.length, 0);
  assert.match(view.webview.html, /assistant-retry/);
});

for (const [name, options] of [['empty workspace', { folders: [] }], ['untrusted workspace', { trusted: false }]]) {
  test(`the assistant waits in an ${name}`, async t => {
    const { provider, view, vscode, events, projects, inspections } = fixture(t, options);
    await provider.resolveWebviewView(view);
    assert.equal(projects.length, 0); assert.equal(inspections.length, 0);
    assert.match(view.webview.html, name === 'empty workspace' ? /Open a folder/ : /Trust the current workspace/);
    assert.match(view.webview.html, /<link rel="stylesheet" href="file:\/\/\/extension\/dist\/scrollbars.css">/);
    assert.match(view.webview.html, /style-src https:\/\/test.vscode-webview.net 'nonce-/);
    vscode.workspace.workspaceFolders = [folder('/workspace')]; vscode.workspace.isTrusted = true;
    await (name === 'empty workspace' ? events.folders() : events.trust());
    assert.equal(projects[0].assistant.workdir, '/workspace');
  });
}

test('a superseded inspection cannot open a worker in the previous folder', async t => {
  let finish;
  const { provider, view, vscode, events, inspections, projects, flushEditor } = fixture(t, {
    folders: [folder('/workspace'), folder('/other-project')],
    inspect: target => target.folderPath === '/workspace' ? new Promise(resolve => { finish = resolve; }) : { projects: [descriptor()], errors: [] },
  });
  const binding = provider.resolveWebviewView(view);
  await new Promise(resolve => setImmediate(resolve));
  vscode.window.activeTextEditor = { document: { uri: 'file:///other-project/index.ts' } };
  events.editor();
  assert.equal(inspections[0][2].aborted, true, 'A real scope change cancels the pending CLI inspection.');
  finish({ projects: [descriptor()], errors: [] });
  await binding;
  assert.equal(projects.length, 0, 'A pending debounce must immediately invalidate the previous inspection.');
  await flushEditor();
  assert.equal(projects.length, 1); assert.equal(projects[0].assistant.workdir, '/other-project');
});

test('switching folders aborts an unfinished conversation mount without showing a stale error', async t => {
  const pending = Promise.withResolvers();
  let originalSignal;
  const f = fixture(t, { folders: [folder('/workspace'), folder('/other-project')], open: async (project, view, signal) => {
    if (project.assistant.workdir === '/workspace') {
      originalSignal = signal;
      await pending.promise;
      signal.throwIfAborted();
    }
    view.webview.html = `<main>${project.assistant.workdir}</main>`;
  } });
  const binding = f.provider.resolveWebviewView(f.view);
  await new Promise(resolve => setImmediate(resolve));
  f.vscode.window.activeTextEditor = { document: { uri: 'file:///other-project/index.ts' } };
  f.events.editor();
  assert.equal(originalSignal.aborted, true);
  pending.resolve();
  await binding;
  await f.flushEditor();
  assert.equal(f.view.webview.html, '<main>/other-project</main>');
  assert.equal(f.sessions.length, 1);
  assert.deepEqual(f.output, []);
});

test('rapid editor changes debounce the rebind while preserving the current conversation', async t => {
  const { provider, view, vscode, events, projects, sessions, flushEditor } = fixture(t, {
    folders: [folder('/workspace'), folder('/other-project')],
  });
  await provider.resolveWebviewView(view);
  vscode.window.activeTextEditor = { document: { uri: 'file:///other-project/first.ts' } };
  events.editor(); t.mock.timers.tick(100);
  vscode.window.activeTextEditor = { document: { uri: 'file:///other-project/latest.ts' } };
  events.editor(); t.mock.timers.tick(149);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(projects.length, 1);
  assert.equal(sessions[0].disposed, false);
  await flushEditor();
  assert.equal(projects.length, 2);
  assert.equal(sessions[0].disposed, true);
  assert.equal(projects[1].assistant.workdir, '/other-project');
});

test('the browser extension host reports that the independent CLI needs Node', async t => {
  const { provider, view, projects, inspections } = fixture(t, { available: false });
  await provider.resolveWebviewView(view);
  assert.equal(projects.length, 0);
  assert.equal(inspections.length, 0);
  assert.ok(view.webview.html.includes('Node'));
});

test('a stopped assistant restores the retry webview resources and can start again', async t => {
  const f = fixture(t, { open: (_project, view) => {
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    view.webview.html = '<main>Assistant ready</main>';
  } });
  await f.provider.resolveWebviewView(f.view);
  f.sessions[0].finish(); await f.sessions[0].closed;
  assert.match(f.view.webview.html, /The steamharness assistant stopped\./);
  assert.match(f.view.webview.html, /data-action="assistant-retry"/);
  assert.equal(f.view.webview.options.localResourceRoots[0]?.toString(), 'file:///extension/dist');
  f.events.editor(); await f.flushEditor();
  assert.equal(f.inspections.length, 1, 'An editor event must not dismiss the stopped state.');
  await f.events.message({ type: 'assistant-retry' });
  assert.equal(f.sessions.length, 2);
  assert.equal(f.view.webview.html, '<main>Assistant ready</main>');
});

test('assistant commands restart an exited CLI before sending the command', async t => {
  const { provider, view, sessions, messages, commands } = fixture(t);
  await provider.resolveWebviewView(view);
  sessions[0].finish(); await sessions[0].closed;
  await commands.get('studio.newAssistantConversation')();
  assert.equal(sessions.length, 2);
  assert.equal(messages.at(-1).command, 'new');
});

test('an assistant notification binds its original folder and exact turn, including a cold view', async t => {
  const f = fixture(t, { folders: [folder('/workspace'), folder('/other')] });
  const reveal = (which, id, current = () => true) => f.provider.reveal(folder(which).uri.toString(), id, 'turn', current);
  await reveal('/other', 'cold');
  await f.provider.resolveWebviewView(f.view);
  assert.equal(f.projects.at(-1).assistant.workdir, '/other');
  assert.deepEqual(f.messages, [{ id: 'cold', turn: 'turn' }]);
  await reveal('/workspace', 'live');
  assert.equal(f.projects.at(-1).assistant.workdir, '/workspace');
  assert.deepEqual(f.messages.at(-1), { id: 'live', turn: 'turn' });
  await assert.rejects(reveal('/missing', 'missing'));
  await assert.rejects(reveal('/workspace', 'stale', () => false));
  f.vscode.workspace.isTrusted = false;
  await assert.rejects(reveal('/workspace', 'untrusted'));
  assert.equal(f.messages.length, 2);
});
