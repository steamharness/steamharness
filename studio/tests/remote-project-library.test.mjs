import assert from 'node:assert/strict';
import { test } from 'node:test';
import { register } from 'tsx/esm/api';

register();
const { registerRemoteProjectLibrary } = await import('../extensions/studio-workstation/src/remote-project-library.ts');

const id = '11111111-1111-4111-8111-111111111111';
const issuer = 'http://127.0.0.1:7126';
const link = `${issuer}/remote-projects/${id}`;
const preview = `http://${id}-0123.preview.localhost:7126/_connect?ticket=example`;

test('public Studio handles Launchpad import with no internal extension layer', async t => {
  const connection = { serverUrl: issuer, accessToken: 'actor-key' };
  let active;
  let owner = 'first-account';
  let input;
  let switchDuringResolve = false;
  const records = new Map();
  const calls = [];
  const commands = new Map();
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([new URL(url).pathname, new Headers(init.headers).get('authorization'), JSON.parse(String(init.body))]);
    if (url.endsWith('/resolve')) {
      if (switchDuringResolve) { owner = 'second-account'; active = { ...connection, accessToken: 'another-key' }; }
      return Response.json({ errCode: 0, data: { id, name: 'Remote bot', url: link, entries: [{ entryId: 'main', type: 'bot' }] } });
    }
    return Response.json({ errCode: 0, data: { name: 'Remote bot', url: preview } });
  });
  const vscode = {
    l10n: { t: value => value },
    env: { language: 'en', uiKind: 2, async openExternal(uri) { calls.push(['browser', uri]); return true; } },
    Uri: { parse: (uri) => uri },
    commands: {
      registerCommand(name, handler) {
        assert.ok(!commands.has(name), `duplicate command: ${name}`);
        commands.set(name, handler);
        return { dispose() {} };
      },
      async executeCommand(name) {
        calls.push([name]);
        if (name === 'studio.launchpadSignIn') active = connection;
      },
    },
    window: {
      async showInputBox(options) {
        assert.equal(options.prompt, 'Enter a project link or connection code');
        return input;
      },
      showWarningMessage(message) { assert.fail(message); },
      createWebviewPanel() { assert.fail('Studio Web opens the remote project outside the frame'); },
    },
  };
  registerRemoteProjectLibrary({ subscriptions: [] }, vscode, {
    async connect() {},
    onDidChange() { return { dispose() {} }; },
    waitForWorkspaceAccount() {},
    getConnection: () => active,
    workspace: () => {
      const scope = owner;
      return { owner: scope, readRemoteProjects: () => records.get(scope) ?? [],
        updateRemoteProjects: edit => { records.set(scope, edit(records.get(scope) ?? [])); } };
    },
  });
  const run = (name, ...args) => {
    const command = commands.get(`studio.internal${name}`);
    assert.ok(command);
    return command(...args);
  };
  await run('ImportRemoteLibraryProject');
  assert.equal(calls.length, 0, 'Cancelling does not start sign-in');
  input = ' a12b34c56d78 ';
  assert.equal(await run('ImportRemoteLibraryProject'), 'first-account');
  assert.deepEqual(calls, [ ['studio.launchpadSignIn'], ['/api/remote-projects/resolve', 'Bearer actor-key', { value: input.trim() }] ]);
  assert.deepEqual(run('ListRemoteLibraryProjects'), { owner: 'first-account', projects: [
    { name: 'Remote bot', uri: link, path: link, remote: true, kind: 'folder', entryTypes: ['bot'], projectType: 'bot' },
  ] });
  input = link;
  await run('ImportRemoteLibraryProject');
  assert.equal(records.get(owner)?.length, 1, 'Reimporting the link does not duplicate the card');
  await run('OpenRemoteLibraryProject', link, owner);
  assert.deepEqual(calls.slice(-2), [[`/api/remote-projects/${id}/open`, 'Bearer actor-key', {}], ['browser', preview]]);
  await run('RemoveRemoteLibraryProject', link, owner);
  assert.deepEqual(run('ListRemoteLibraryProjects'), { owner: 'first-account', projects: [] });

  switchDuringResolve = true;
  assert.equal(await run('ImportRemoteLibraryProject'), undefined);
  assert.deepEqual(run('ListRemoteLibraryProjects'), { owner: 'second-account', projects: [] });
  assert.equal(records.get('first-account')?.length, 0);
  const beforeStaleOpen = calls.length;
  await run('OpenRemoteLibraryProject', link, 'first-account');
  assert.equal(calls.length, beforeStaleOpen);
  active = undefined;
  assert.equal(run('ListRemoteLibraryProjects'), undefined);
});

test('the built-in Studio remote import uses the packaged Chinese prompt', async () => {
  const { configureLocalization } = await import('../extensions/studio-workstation/src/localization.ts');
  const { default: chinese } = await import('../extensions/studio-workstation/l10n/bundle.l10n.zh-cn.json', { with: { type: 'json' } });
  const commands = new Map();
  configureLocalization(chinese, 'zh-cn');
  try {
    registerRemoteProjectLibrary({ subscriptions: [] }, {
      commands: { registerCommand(name, handler) { commands.set(name, handler); } },
      window: { async showInputBox({ title, prompt }) {
        assert.equal(title, chinese['Add Remote Project']);
        assert.equal(prompt, chinese['Enter a project link or connection code']);
      } },
    }, { getConnection() {}, onDidChange() {} });
    await commands.get('studio.internalImportRemoteLibraryProject')();
  } finally {
    configureLocalization({}, 'en');
  }
});

test('desktop Launchpad targets the newly created editor group even if the Launchpad keeps focus', async t => {
  const connection = { serverUrl: issuer, accessToken: 'actor-key' };
  const owner = 'first-account';
  const calls = [];
  const commands = new Map();
  const launchpadGroup = { viewColumn: 1, tabs: [] };
  const otherGroup = { viewColumn: 2, tabs: [] };
  const projectGroup = { viewColumn: 3, tabs: [] };
  const all = [launchpadGroup, otherGroup];
  const panel = {
    webview: { html: '' },
    onDidDispose() { return { dispose() {} }; },
    reveal(column) { calls.push(['reveal', column]); },
  };
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push([new URL(url).pathname]);
    return Response.json({ errCode: 0, data: { name: 'Remote bot', url: preview } });
  });
  const vscode = {
    l10n: { t: value => value },
    env: { language: 'en', uiKind: 1, openExternal() { assert.fail('Desktop Launchpad should use the Studio window'); } },
    commands: {
      registerCommand(name, handler) {
        assert.ok(!commands.has(name), `duplicate command: ${name}`);
        commands.set(name, handler);
        return { dispose() {} };
      },
      async executeCommand(name) {
        calls.push([name]);
        all.push(projectGroup);
      },
    },
    window: {
      tabGroups: { all, activeTabGroup: launchpadGroup, close() { assert.fail('The newly created window should stay open'); } },
      createWebviewPanel(viewType, title, column) {
        calls.push([viewType, title, column]);
        return panel;
      },
      showWarningMessage(message) { assert.fail(message); },
    },
  };
  registerRemoteProjectLibrary({ subscriptions: [] }, vscode, {
    async connect() {},
    onDidChange() { return { dispose() {} }; },
    waitForWorkspaceAccount() {},
    getConnection: () => connection,
    workspace: () => ({ owner, readRemoteProjects: () => [{ id, name: 'Remote bot', link, entryTypes: ['bot'] }], updateRemoteProjects() {} }),
  });

  const open = commands.get('studio.internalOpenRemoteLibraryProject');
  assert.ok(open);
  await Promise.all([open(link, owner), open(link, owner)]);
  assert.deepEqual(calls, [
    [`/api/remote-projects/${id}/open`],
    ['workbench.action.newEmptyEditorWindow'],
    ['studio.remoteProject', 'Remote bot', projectGroup.viewColumn],
    ['reveal', projectGroup.viewColumn],
  ]);
  assert.ok(panel.webview.html.includes(`src="${preview}"`));
});
