import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { studioProtocols } from '../../shared/server-auth/index.ts';
import { publicServiceUrls } from '../../shared/service-urls/index.ts';

const compiled = await build({ stdin: { resolveDir: process.cwd(), contents: `
  export { AccountController } from './extensions/studio-workstation/src/workflow-auth.ts';
  export { studioAuthChannel } from './extensions/studio-workstation/src/studio-service-channel.ts';
  export { LocalAccountSessions } from './extensions/studio-workstation/src/account-sessions-node.ts';
  export { LocalUserModelStorage, LocalProjectGrantStorage, withUserModelWriteLock } from './extensions/studio-workstation/src/user-models-node.ts';
` }, bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false });
const compiledUserSettings = await build({ entryPoints: ['extensions/studio-workstation/src/workflow-user-settings.ts'], bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], write: false });
const require = createRequire(import.meta.url);
class Emitter {
  listeners = new Set();
  event = callback => { this.listeners.add(callback); return { dispose: () => this.listeners.delete(callback) }; };
  fire(value) { for (const callback of this.listeners) { callback(value); } }
  dispose() { this.listeners.clear(); }
}

function launchpadSettingsView() {
  const received = new Emitter(), disposed = new Emitter(), visibility = new Emitter(), messages = [];
  return {
    visible: true, onDidChangeVisibility: visibility.event, onDidDispose: disposed.event,
    setVisible(value) { this.visible = value; visibility.fire(); },
    dispose: () => disposed.fire(), messages,
    send: message => Promise.all([...received.listeners].map(listener => listener(message))),
    webview: { cspSource: 'test-source', asWebviewUri: value => value, onDidReceiveMessage: received.event,
      postMessage: async message => { messages.push(message); return true; } },
  };
}

async function fixture(t, { signedIn = true, sessionCookie, platform = true, connect = signedIn && platform, launchpad = false, serverUrl, uiKind = 1, uriScheme, buildChannel, localStoragePath, legacyModels, migrateLegacyModels, productInfo, workspaceFactory, startupFetch } = {}) {
  const focus = new Emitter(), secretsChanged = new Emitter(), configuration = new Emitter(), intervals = new Set(), sessions = [];
  const f = { fetch: startupFetch, profile: { userId: 'user', email: 'user@example.test', displayName: 'User', avatarUrl: 'data:image/png;base64,b2xk' }, languagePreference: 'system', requests: 0, requestUrls: [], statuses: [], messages: [], opened: [], copied: [], commands: new Map(), executed: [], serializers: new Map(), panels: [] };
  const defaults = { 'editor.fontSize': 14, 'studio.project.serverUrl': 'https://obsolete.example.test' };
  const user = {}, workspace = {}, writes = [];
  const saved = new Map();
  const stored = signedIn ? JSON.stringify({ serverUrl: serverUrl ?? 'http://127.0.0.1:7126', accessToken: 'test-token', apiKeyId: 'test-key', user: f.profile, sessionCookie }) : undefined;
  const secretReads = [];
  const disposable = { dispose() {} };
  const vscode = {
    EventEmitter: Emitter, StatusBarAlignment: { Left: 1 }, ProgressLocation: { Notification: 1 },
    Disposable: { from: (...items) => ({ dispose: () => items.forEach(item => item.dispose()) }) },
    Uri: { parse: value => ({ toString: () => value, toJSON: () => value }), joinPath: (_base, ...parts) => ({ toString: () => `file:///extension/${parts.join('/')}` }) },
    ThemeIcon: class { constructor(id) { this.id = id; } }, ViewColumn: { Active: 1 },
    env: { language: 'en', uiKind, uriScheme, openExternal: async uri => { f.opened.push(uri.toString()); return true; }, clipboard: { writeText: async text => { f.copied.push(text); } } },
    UIKind: { Desktop: 1, Web: 2 },
    version: '1.141.0', extensions: { all: [], onDidChange: configuration.event },
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    commands: {
      registerCommand: (id, callback) => { f.commands.set(id, callback); return disposable; },
      executeCommand: async (id, ...args) => {
        f.executed.push({ id, args });
        if (id === 'studio.internalIsLaunchpad') { return launchpad; }
        if (id === 'studio.internalGetProductInfo') { return productInfo; }
        if (id === 'studio.internalGetDisplayLanguage') { return f.languagePreference; }
        if (id === 'studio.internalGetDesktopNotificationStatus') { return f.desktopNotificationStatus; }
        if (id === 'studio.internalOpenNotificationSettings') { return true; }
        if (id === 'studio.internalSetDisplayLanguage') {
          await f.beforeLanguage?.(args[0]);
          if (f.languageError) { throw new Error('Fixture language failure'); }
          if (!f.cancelLanguage) { f.languagePreference = args[0]; }
          return f.languagePreference;
        }
      },
    },
    authentication: { registerAuthenticationProvider: (_id, _label, provider) => {
      f.provider = provider; provider.onDidChangeSessions(event => sessions.push(event)); return disposable;
    } },
    workspace: { workspaceFolders: [{}], getConfiguration: (prefix = '') => ({
      get: key => { key = prefix ? `${prefix}.${key}` : key; return workspace[key] ?? user[key] ?? defaults[key]; },
      inspect: key => ({ defaultValue: defaults[key], globalValue: user[key], workspaceValue: workspace[key] }),
      update: async (key, value, target) => {
        writes.push({ key, value, target });
        await f.beforeWrite?.({ key, value, target });
        const values = target === 2 ? workspace : user;
        if (value === undefined) { delete values[key]; } else { values[key] = value; }
        configuration.fire({ affectsConfiguration: affected => affected === key });
      },
    }), onDidChangeConfiguration: configuration.event, onDidChangeWorkspaceFolders: configuration.event },
    window: { registerUriHandler: handler => { f.uriHandler = handler; return disposable; }, state: { focused: true }, onDidChangeWindowState: focus.event,
      showInputBox: async () => assert.fail('Connections must use the startup Server without prompting'),
      withProgress: async (_options, run) => {
        const cancel = new Emitter(); f.cancelAi = () => cancel.fire();
        return run({}, { onCancellationRequested: cancel.event, isCancellationRequested: false });
      },
      registerWebviewPanelSerializer: (type, serializer) => { f.serializers.set(type, serializer); if (type === 'studio.settings') { f.serializer = serializer; } return disposable; },
      registerWebviewViewProvider: (id, provider) => { assert.equal(id, 'studio.launchpadSettings'); f.settingsProvider = provider; return disposable; },
      createStatusBarItem: () => { const item = { show() {}, dispose() {} }; f.statuses.push(item); return item; },
      createWebviewPanel: (type, title, _column, options) => {
        const disposed = new Emitter(), received = new Emitter(), changed = new Emitter();
        const messages = [];
        const panel = { type, title, visible: true, options,
          reveal: () => { f.panel = panel; f.message = panel.message; }, onDidDispose: disposed.event, onDidChangeViewState: changed.event,
          dispose: () => { if (!panel.disposed) { panel.disposed = true; panel.visible = false; disposed.fire(); } },
          webview: { cspSource: 'test-source', messages, asWebviewUri: value => value, postMessage: async message => { messages.push(message); f.messages.push(message); },
            onDidReceiveMessage: callback => { f.message = panel.message = callback; return received.event(callback); } } };
        f.panel = panel; f.viewType = type; f.panels.push(panel);
        return panel;
      } },
  };
  const module = { exports: {} };
  runInNewContext(compiled.outputFiles[0].text, {
    __STEAMHARNESS_SERVICE_CHANNEL__: buildChannel,
    module, exports: module.exports, require: id => id === 'vscode' ? vscode : require(id), URL, URLSearchParams, TextEncoder, btoa, Error, AbortSignal, AbortController, structuredClone, crypto: globalThis.crypto, setTimeout, clearTimeout,
    process: { platform: process.platform, getuid: process.getuid },
    fetch: async (url, options) => {
      f.requests++;
      f.requestUrls.push(url);
      const response = await f.fetch?.(url, options);
      if (response) { return response; }
      if (url.endsWith('/device/start')) return Response.json({errCode:0,data:{deviceCode:'host-device-secret',userCode:'ABCD-1234',verificationUriComplete:`${url.replace(/\/api\/auth\/device\/start$/, '')}/login/device?user_code=ABCD-1234`,intervalSeconds:1,expiresAt:new Date(Date.now()+60000).toISOString()}});
      if (url.endsWith('/device/token')) return Response.json({errCode:0,data:{accessToken:'test-token',apiKey:{id:'test-key'},user:f.profile}});
      if (url.endsWith('/device/cancel')) return Response.json({errCode:0,data:{cancelled:true}});
      return Response.json({errCode:0,data:{profile:f.profile,principal:{apiKeyId:'test-key'}}});
    },
    setInterval: (callback, ms) => { const timer = { callback, ms, unref() {} }; intervals.add(timer); return timer; },
    clearInterval: timer => intervals.delete(timer),
  });
  const localSessions = localStoragePath ? new module.exports.LocalAccountSessions(localStoragePath) : undefined;
  const modelsDirectory = localStoragePath && path.join(localStoragePath, 'user-models');
  const modelStorage = modelsDirectory ? new module.exports.LocalUserModelStorage(modelsDirectory) : undefined;
  const grantStorage = localStoragePath ? new module.exports.LocalProjectGrantStorage(path.join(localStoragePath, 'project-access')) : undefined;
  const modelWriteLock = modelsDirectory ? run => module.exports.withUserModelWriteLock(modelsDirectory, run) : undefined;
  const unavailable = () => { if (localSessions) throw new Error('OS keychain is unavailable'); };
  const context = { extension: { packageJSON: { version: '0.1.0' } }, subscriptions: [], secrets: {
    get: async key => {
      secretReads.push(key);
      if (key === 'studio.agent.models' && legacyModels) return JSON.stringify(legacyModels);
      unavailable();
      return saved.has(key) ? saved.get(key) : key.startsWith('studio.project') ? stored : undefined;
    },
    store: async (key, value) => { unavailable(); saved.set(key, value); }, delete: async key => { unavailable(); saved.set(key, undefined); }, onDidChange: secretsChanged.event } };
  const controller = new module.exports.AccountController(context, modelWriteLock, platform, serverUrl, value => createHash('sha256').update(value).digest('hex'),
    undefined, localSessions, workspaceFactory, undefined, modelStorage, grantStorage, { migrateLegacyModels });
  await controller.initialize();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    controller.dispose();
    modelStorage?.dispose();
    grantStorage?.dispose();
    localSessions?.dispose();
  };
  t.after(close);
  if (connect) await controller.connect();
  return Object.assign(f, { controller, close, intervals, sessions, vscode, user, workspace, writes, secretReads, saved, localSessions, sessionKey: `studio.project.account.${module.exports.studioAuthChannel}`,
    secretChanged: key => secretsChanged.fire({ key }),
    focus: focused => { vscode.window.state.focused = focused; focus.fire({ focused }); },
    poll: () => { for (const timer of intervals) { timer.callback(); } },
  });
}

test('Server pages reuse Studio credentials and discard a handoff if the account signs out', async t => {
  const f = await fixture(t), code = 'A'.repeat(43);
  f.fetch = async (url, options) => {
    if (url.endsWith('/api/auth/me')) return undefined;
    assert.equal(url, 'http://127.0.0.1:7126/api/auth/browser-session');
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    assert.deepEqual(JSON.parse(options.body), { returnTo: '/projects/main' });
    return Response.json({ errCode: 0, data: { code } });
  };
  await f.controller.openServerPage('/projects/main');
  assert.equal(f.executed.at(-1).id, 'simpleBrowser.show');
  assert.deepEqual([...f.executed.at(-1).args], [`http://127.0.0.1:7126/api/auth/browser-session?code=${code}`]);
  let finish;
  f.fetch = url => url.endsWith('/api/auth/browser-session') ? new Promise(resolve => { finish = resolve; }) : undefined;
  const pending = f.controller.openServerPage('/projects/main');
  await until(() => finish);
  await f.controller.invalidate(f.controller.getConnection());
  finish(Response.json({ errCode: 0, data: { code } }));
  await pending;
  assert.equal(f.executed.filter(item => item.id === 'simpleBrowser.show').length, 1);
});

async function until(read) {
  for (let i = 0; i < 100; i++) {
    await new Promise(resolve => setImmediate(resolve));
    if (read()) { return; }
  }
  assert.fail('Expected asynchronous operation did not finish');
}

test('only a visible, trusted dependency view can grant access, and switching or reloading cancels pending approval', async t => {
  const f = await fixture(t,{connect:false});
  const calls = [], saved = [];
  let finish;
  f.controller.setProjectDependencies({
    snapshot: async () => ({revision:'first',callers:[],providers:[]}),
    edit: async (input,active) => {
      calls.push(input.action);
      await new Promise(resolve => { finish=resolve; });
      if (!active()) return false;
      saved.push(input.action);
      return true;
    },
  });
  f.controller.open({section:'general'});
  const panel = f.panel;
  const bind = {type:'settings-dependencies',action:'bind',revision:'first'};
  const navigate = section => panel.message({type:'settings-view-state',state:{section}});
  await panel.message({type:'ready'});
  await panel.message(bind);
  await navigate('project-dependencies');
  await panel.message(bind);
  assert.equal(f.messages.filter(message=>message.type==='settings-dependencies').at(-1).error,'Trust the current workspace first.');
  f.vscode.workspace.isTrusted = true;
  panel.visible = false;
  await panel.message(bind);
  assert.deepEqual(calls,[]);
  panel.visible = true;
  for (const change of ['switch','reload','trust']) {
    const request = panel.message(bind);
    await panel.message(bind);
    if (change==='switch') { await navigate('general'); await navigate('project-dependencies'); }
    if (change==='reload') await panel.message({type:'ready'});
    if (change==='trust') f.vscode.workspace.isTrusted = false;
    finish(); await request;
  }
  const revoke = panel.message({...bind,action:'revoke'});
  finish(); await revoke;
  assert.deepEqual(calls,['bind','bind','bind','revoke']);
  assert.deepEqual(saved,['revoke']);
  assert.equal(f.requests,0);
});

test('settings and account commands share one tab and navigate to their requested categories', async t => {
  const f = await fixture(t);
  f.commands.get('studio.openSettings')({ section: 'editor', query: 'editor.fontSize' });
  const panel = f.panel;
  await f.message({ type: 'ready' });
  assert.equal(f.viewType, 'studio.settings');
  assert.equal(f.messages.filter(message => message.type === 'settings-navigate').at(-1).state.section, 'editor');
  f.commands.get('studio.openAccount')();
  assert.equal(f.panel, panel);
  assert.equal(f.messages.filter(message => message.type === 'settings-navigate').at(-1).state.section, 'account');
  f.commands.get('studio.openSettings')();
  assert.equal(f.panel, panel);
  assert.equal(f.messages.filter(message => message.type === 'settings-navigate').at(-1).state.section, 'general');
  assert.ok(!JSON.stringify(f.messages).includes('test-token'));
});

test('selecting Models loads current plan offers when the built-in model catalogue is empty', async t => {
  const f = await fixture(t, { connect: false });
  let calls = 0, modelReads = 0, finish;
  const url = 'http://127.0.0.1:7126/settings/ai#ai-group-subscriptions';
  const offers = [{ name: 'Offer', price: 'CN¥25.00 / 30 days', url: 'http://127.0.0.1:7126/settings/ai#ai-subscription-25' }];
  f.controller.registerModelCatalogProvider({ load: async () => { ++modelReads; return { entries: [] }; },
    loadPlans: () => { ++calls; return new Promise(resolve => { finish = resolve; }); } });
  await f.controller.getSystemModelCatalog(new AbortController().signal);
  f.commands.get('studio.openSettings')({ section: 'general' });
  const panel = f.panel;
  await panel.message({ type: 'ready' });
  assert.equal(f.requests, 0, 'General settings never restore the account');
  assert.equal(calls, 0);
  await panel.message({ type: 'settings-view-state', state: { section: 'models' } });
  const latest = () => panel.webview.messages.filter(message => message.type === 'settings-models').at(-1)?.state.plans;
  await until(() => finish);
  assert.equal(calls, 1);
  assert.equal(latest().loading, true);
  finish({ url, offers });
  await until(() => latest()?.catalog);
  assert.deepEqual(latest().catalog, { url, offers });
  const reads = modelReads;
  await panel.message({ type: 'retry-model-plans' });
  await panel.message({ type: 'retry-model-plans' });
  assert.equal(calls, 2, 'Pending plan retries are deduplicated');
  assert.equal(modelReads, reads);
  finish({ url, offers });
  await until(() => latest()?.catalog && !latest().loading);
  assert.deepEqual(new Set(f.requestUrls.map(url => new URL(url).pathname)), new Set(['/api/auth/me', '/api/ai/preferences']));
  assert.equal(f.opened.length, 0);
  assert.ok(!JSON.stringify(panel.webview.messages).includes('test-token'));
});

test('model billing uses the scoped host account, refreshes available models after saving and clears on sign-out', async t => {
  const f = await fixture(t);
  const model = 'balance-model';
  let enabled = false, reads = 0, writes = 0, complete;
  const response = data => Response.json({ errCode: 0, data });
  f.fetch = (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    if (!url.endsWith('/api/ai/preferences')) return;
    const preference = { model, balance: enabled, balanceAvailable: true, plans: [], order: [], defaultOrder: [], isDefault: false };
    if (options.method === 'GET') {
      reads++;
      return response({ balance: 12.34, canRecharge: true, balanceCreditCnyCents: 100,
        preferences: [preference], upstreamKey: 'private-gateway-test', unrelatedBalance: 90 });
    }
    assert.equal(options.method, 'PATCH');
    assert.equal(options.credentials, 'omit');
    assert.deepEqual(JSON.parse(options.body), { model, balance: !enabled });
    writes++;
    return new Promise(resolve => {
      complete = () => {
        enabled = !enabled;
        resolve(response({ ...preference, balance: enabled }));
      };
    });
  };
  f.controller.registerModelCatalogProvider({ load: async () => ({ entries: enabled
    ? [{ id: 'system', name: 'System', models: [{ id: model, name: 'Balance model' }] }] : [] }) });
  f.controller.open({ section: 'models' });
  await f.message({ type: 'ready' });
  const current = () => f.messages.filter(message => message.type === 'settings-model-billing').at(-1)?.state;
  await until(() => current()?.snapshot);
  assert.equal(current().snapshot.balance, 12.34);
  assert.equal(reads, 1);
  const scope = current().scope;
  await f.message({ type: 'settings-model-billing-action', action: 'plans', scope: 'stale' });
  assert.deepEqual(f.opened, []);
  await f.message({ type: 'settings-model-billing-action', action: 'plans', scope, url: 'https://untrusted.example/' });
  assert.deepEqual(f.opened, ['http://localhost:7129/?resource=ai-plan']);
  await f.message({ type: 'settings-model-billing-action', action: 'recharge', scope });
  assert.equal(f.opened.at(-1), 'http://127.0.0.1:7126/settings/ai#ai-balance');
  const update = (scope, balance, requestId) =>
    f.message({ type: 'settings-model-billing-update', scope, model, change: { balance }, requestId });
  await update('stale', true, 'stale');
  assert.equal(writes, 0);
  const pending = update(scope, true, 'enable');
  await until(() => complete);
  assert.equal(current().snapshot.preferences[0].balance, false);
  assert.equal(current().saving, model);
  await update(scope, true, 'repeat');
  assert.equal(writes, 1);
  complete();
  await pending;
  await until(() => f.controller.getUserAgentModels().some(entry => entry.model === model));
  assert.equal(current().snapshot.preferences[0].balance, true);
  assert.doesNotMatch(JSON.stringify(f.messages), /test-token|private-gateway-test|unrelatedBalance/);
  const late = update(scope, false, 'late');
  await until(() => writes === 2);
  await f.commands.get('studio.logout')();
  complete();
  await late;
  assert.equal(current().snapshot, undefined);
  assert.equal(f.messages.some(message => message.type === 'settings-model-billing-result' && message.requestId === 'late'), false);
});

test('browsing plans stays available when the Server declines top-ups, with no order or payment request', async t => {
  const f = await fixture(t, { uiKind: 2, serverUrl: 'https://tenant.example/work' });
  f.fetch = (url, options) => {
    if (url.endsWith('/api/ai/preferences')) {
      assert.equal(options.method, 'GET');
      return Response.json({ errCode: 0, data: { balance: 0, canRecharge: false, preferences: [] } });
    }
  };
  f.controller.open({ section: 'models' });
  await f.message({ type: 'ready' });
  const current = () => f.messages.filter(message => message.type === 'settings-model-billing').at(-1)?.state;
  await until(() => current()?.snapshot);
  const scope = current().scope;
  await f.message({ type: 'settings-model-billing-action', action: 'recharge', scope });
  await f.message({ type: 'settings-model-billing-action', action: 'plans', scope });
  assert.deepEqual(f.opened, ['https://tenant.example/work/settings/ai#ai-products']);
  assert.ok(!f.requestUrls.some(url => /orders|payments/.test(url)));
});

test('returning from checkout refreshes only visible settings and coalesces focus changes', async t => {
  const f = await fixture(t);
  let reads = 0, available = false;
  f.controller.registerModelCatalogProvider({ load: async () => {
    ++reads;
    return {
      configuredModels: [{ id: 'one', name: 'One', available }],
      entries: [{ id: 'model-one', name: 'Test', models: [{ id: 'one', name: 'One' }] }],
    };
  } });
  f.controller.open({ section: 'models' });
  await f.message({ type: 'ready' });
  await f.controller.getSystemModelCatalog(new AbortController().signal);
  assert.equal(f.controller.getUserAgentModels().length, 0);
  const before = reads;
  let runtimeChanges = 0;
  f.controller.onDidChangeUserModels(() => { ++runtimeChanges; });
  available = true;
  f.focus(false); f.focus(true); f.focus(false); f.focus(true);
  await delay(400);
  assert.equal(reads, before + 1);
  assert.equal(f.controller.getUserAgentModels()[0].model, 'one');
  assert.equal(runtimeChanges, 1, 'Only the newly available model should notify the runtime');
  const previous = f.messages.length;
  f.focus(false); f.focus(true);
  await delay(400);
  assert.equal(reads, before + 2, 'Recheck eligibility on return even after a recent read');
  assert.equal(runtimeChanges, 1, 'A background check does not invalidate project settings');
  assert.ok(!f.messages.slice(previous).some(m => m.type === 'settings' || m.state?.catalogLoading));
  f.focus(false); f.focus(true);
  await f.message({ type: 'settings-view-state', state: { section: 'general' } });
  await delay(400);
  assert.equal(reads, before + 2);
});

test('desktop settings expose IM notifications when account services are available', async t => {
  for (const [platform, uiKind, enabled] of [[true, 1, true], [true, 2, false], [false, 1, false]]) {
    const f = await fixture(t, { platform, uiKind, connect: false });
    f.desktopNotificationStatus = { platform: 'macos', permission: 'denied', appName: 'SteamHarness Dev' };
    f.commands.get('studio.openSettings')({ section: 'notifications' });
    await f.message({ type: 'ready' });
    const latest = () => f.messages.filter(message => message.type === 'settings').at(-1)?.state;
    if (enabled) await until(() => latest()?.desktopNotificationStatus);
    assert.equal(latest().items.filter(item => item.section === 'notifications').length, enabled ? 2 : 0);
    assert.equal(latest().desktopNotificationStatus, enabled ? f.desktopNotificationStatus : undefined);
    await f.message({ type: 'settings-action', action: 'notification-settings' });
    assert.equal(f.executed.some(({ id }) => id === 'studio.internalOpenNotificationSettings'), enabled);
    assert.equal(f.executed.some(({ id }) => id === 'studio.internalGetDesktopNotificationStatus'), enabled);
  }
});

test('Tools settings keep their own navigation and only the visible view can change preferences', async t => {
  const f = await fixture(t, { launchpad: true, signedIn: false });
  const open = async tool => {
    const view = launchpadSettingsView();
    await f.settingsProvider.resolveWebviewView(view, { state: tool ? { workbenchTool: true } : undefined }, { isCancellationRequested: false });
    await view.send({ type: 'ready' });
    return view;
  };
  const section = view => view.messages.filter(m => m.type === 'settings-navigate').at(-1).state.section;
  const update = value => ({ type: 'settings-update', key: 'editor.fontSize', value, target: 'user' });
  const first = await open(true);
  assert.equal(section(first), 'general');
  await first.send({ type: 'settings-view-state', state: { section: 'editor', query: 'font' } });
  await first.send(update(16));
  first.setVisible(false);
  await first.send(update(22));
  assert.equal(f.user['editor.fontSize'], 16);
  const other = await open(true);
  assert.equal(section(other), 'general');
  await other.send({ type: 'settings-models-account' });
  assert.equal(section(other), 'account');
  assert.equal(f.executed.some(command => command.id === 'studio.internalShowLaunchpadSettings'), false);
  other.setVisible(false);
  first.setVisible(true);
  assert.equal(f.controller.viewState.section, 'editor');
  assert.equal(f.controller.viewState.query, 'font');
  const execute = f.vscode.commands.executeCommand;
  let full;
  f.vscode.commands.executeCommand = async (id, ...args) => {
    if (id !== 'studio.internalShowLaunchpadSettings') return execute(id, ...args);
    first.setVisible(false);
    full = await open(false);
  };
  await f.commands.get('studio.openSettings')({ section: 'about' });
  assert.equal(section(full), 'about');
  full.dispose();
  first.setVisible(true);
  other.dispose();
  await first.send(update(18));
  assert.equal(f.user['editor.fontSize'], 18);
  assert.equal(f.controller.viewState.query, 'font');
  assert.equal(first.messages.filter(m => m.type === 'settings-navigate').length, 1);
  assert.equal(f.panels.length, 0);
  first.dispose();
});

test('a Tools settings save finishes in the originating tab after switching away, but not after it closes', async t => {
  const f = await fixture(t, { launchpad: true, platform: false, signedIn: false });
  const tab = launchpadSettingsView();
  await f.settingsProvider.resolveWebviewView(tab, { state: { workbenchTool: true } }, { isCancellationRequested: false });
  await tab.send({ type: 'ready' });
  let finish;
  f.beforeWrite = () => new Promise(resolve => { finish = resolve; });
  const save = value => tab.send({ type: 'settings-update', key: 'editor.fontSize', value, target: 'user' });
  const receipts = view => view.messages.filter(m => m.type === 'settings-saved');
  const first = save(19);
  await until(() => finish);
  tab.setVisible(false);
  const second = launchpadSettingsView();
  await f.settingsProvider.resolveWebviewView(second, { state: { workbenchTool: true } }, { isCancellationRequested: false });
  await second.send({ type: 'ready' });
  finish(); await first;
  assert.equal(receipts(tab).length, 1);
  assert.equal(receipts(second).length, 0);
  second.dispose();
  tab.setVisible(true);
  finish = undefined;
  const last = save(20);
  await until(() => finish);
  tab.dispose();
  finish(); await last;
  assert.equal(receipts(tab).length, 1);
});

test('launchpad settings reuse the account page without creating an editor or login panel', async t => {
  const productInfo = { studioVersion: '0.3.4', logo: 'data:image/png;base64,AA==' };
  const f = await fixture(t, { launchpad: true, signedIn: false, productInfo });
  const execute = f.vscode.commands.executeCommand;
  let current, opens = 0;
  f.vscode.commands.executeCommand = async (id, ...args) => {
    if (id === 'studio.internalCloseLaunchpadSettings') { current?.dispose(); current = undefined; return; }
    if (id === 'studio.openSettings') return f.commands.get(id)(...args);
    if (id !== 'studio.internalShowLaunchpadSettings') return execute(id, ...args);
    assert.deepEqual(args, ['Settings']);
    if (current) return;
    ++opens;
    current = launchpadSettingsView();
    await f.settingsProvider.resolveWebviewView(current, {}, { isCancellationRequested: false });
  };
  await f.commands.get('studio.openSettings')({ section: 'account', target: 'user' });
  const first = current;
  assert.match(first.webview.html, /data-launchpad="true"/);
  assert.match(first.webview.html, /account-ui\.js/);
  await first.send({ type: 'ready' });
  const section = view => view.messages.filter(message => message.type === 'settings-navigate').at(-1).state.section;
  assert.equal(section(first), 'account');
  await first.send({ type: 'open-login' });
  assert.ok(f.executed.some(({ id }) => id === 'studio.launchpadSignIn'));
  for (const action of ['json-user', 'keybindings']) await first.send({ type: 'settings-action', action });
  assert.ok(!f.executed.some(({ id }) => id.startsWith('workbench.action.')));
  await f.commands.get('studio.openSettings')({ section: 'general' });
  assert.equal(current, first);
  assert.equal(section(first), 'general');
  await f.vscode.commands.executeCommand('studio.internalCloseLaunchpadSettings');
  const module = { exports: {} };
  runInNewContext(compiledUserSettings.outputFiles[0].text, { module, exports: module.exports, require: () => f.vscode });
  const shortcut = key => module.exports.openProjectUserSettings({ type: 'workflow-user-settings', version: 1, key });
  await shortcut('agent.permissionPolicy');
  await current.send({ type: 'ready' });
  assert.notEqual(current, first);
  assert.equal(section(current), 'permissions');
  await shortcut('agent.model');
  assert.equal(section(current), 'models');
  await f.commands.get('studio.openSettings')({ section: 'account' });
  assert.equal(section(current), 'account');
  await f.commands.get('studio.openSettings')({ section: 'about', target: 'user' });
  assert.equal(section(current), 'about');
  const { state } = current.messages.filter(message => message.type === 'settings').at(-1);
  assert.equal(state.studioVersion, productInfo.studioVersion);
  assert.equal(state.studioLogo, productInfo.logo);
  assert.equal(state.vscodeVersion, f.vscode.version);
  assert.equal(opens, 2);
  assert.equal(f.panels.length, 0);
});

for (const signedIn of [true, false]) {
  test(`embedded permission shortcuts open and reuse the user permissions page while ${signedIn ? 'signed in' : 'signed out'}`, async t => {
    const f = await fixture(t, { signedIn });
    f.vscode.commands.executeCommand = async (id, ...args) => f.commands.get(id)?.(...args);
    const module = { exports: {} };
    runInNewContext(compiledUserSettings.outputFiles[0].text, { module, exports: module.exports, require: () => f.vscode });
    const open = () => module.exports.openProjectUserSettings({ type: 'workflow-user-settings', version: 1, key: 'agent.permissionPolicy' });
    await open();
    const panel = f.panel;
    await panel.message({ type: 'ready' });
    assert.equal(panel.type, 'studio.settings');
    const navigation = () => JSON.parse(JSON.stringify(panel.webview.messages.filter(message => message.type === 'settings-navigate').at(-1).state));
    const destination = { section: 'permissions', query: '', target: 'user', scroll: 0 };
    assert.deepEqual(navigation(), destination);
    await panel.message({ type: 'settings-view-state', state: { section: 'editor', query: 'editor.fontSize', target: 'workspace' } });
    await open();
    assert.equal(f.panel, panel);
    assert.equal(f.panels.length, 1, 'The shortcut must reuse settings instead of creating another tab.');
    assert.deepEqual(navigation(), destination);
    await panel.message({ type: 'ready' });
    assert.deepEqual(navigation(), destination, 'Rehydrating the settings webview must preserve the permission destination.');
  });
}

test('Launchpad reports a local device-start outage once, then retries on the same server', async t => {
  const serverUrl = 'http://127.0.0.1:7126';
  const f = await fixture(t, { signedIn: false, launchpad: true, serverUrl });
  const view = launchpadSettingsView();
  await f.settingsProvider.resolveWebviewView(view, {}, { isCancellationRequested: false });
  const execute = f.vscode.commands.executeCommand;
  f.vscode.commands.executeCommand = (id, ...args) => id === 'studio.launchpadSignIn' ? f.commands.get(id)() : execute(id, ...args);
  await view.send({ type: 'ready' });
  const account = () => view.messages.filter(message => message.type === 'account').at(-1);
  f.fetch = () => { throw new TypeError('fetch failed'); };
  await view.send({ type: 'open-login' });
  assert.equal(account().state.status, 'error');
  assert.match(account().state.error, /Cannot connect to SteamHarness Server at 127\.0\.0\.1:7126/);
  assert.equal(account().busy, false);
  assert.equal(account().loginUrl, undefined);
  assert.doesNotMatch(JSON.stringify(view.messages), /fetch failed/);
  assert.equal(view.messages.some(message => message.type === 'error'), false);
  assert.equal(f.opened.length, 0);
  let approve;
  f.fetch = url => url.endsWith('/device/token') ? new Promise(resolve => { approve = resolve; }) : undefined;
  const pending = view.send({ type: 'open-login' });
  await until(() => approve);
  assert.equal(account().busy, true);
  assert.equal(account().loginUrl, serverUrl + '/login/device?user_code=ABCD-1234');
  assert.equal(account().state.error, undefined);
  await view.send({ type: 'open-login' });
  await view.send({ type: 'ready' });
  assert.equal(account().busy, true);
  assert.equal(f.opened.length, 1);
  approve();
  await pending;
  assert.equal(account().state.status, 'authenticated');
  assert.equal(account().busy, false);
  assert.equal(account().loginUrl, undefined);
  assert.doesNotMatch(JSON.stringify(view.messages), /host-device-secret|test-token/);
  assert.ok(f.requestUrls.every(url => url.startsWith(serverUrl + '/')));
});

test('cancelling from Launchpad clears the pending link and cancels only the active device request', async t => {
  const f = await fixture(t, { signedIn: false, launchpad: true });
  const view = launchpadSettingsView();
  await f.settingsProvider.resolveWebviewView(view, {}, { isCancellationRequested: false });
  await view.send({ type: 'ready' });
  f.fetch = (url, options) => {
    if (url.endsWith('/device/token')) return new Promise((_, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    });
  };
  const request = f.commands.get('studio.launchpadSignIn')();
  const rejection = assert.rejects(request, /Sign-in cancelled/);
  await until(() => f.requestUrls.some(url => url.endsWith('/device/token')));
  await view.send({ type: 'cancel-login' }); await rejection;
  const result = view.messages.filter(message => message.type === 'account').at(-1);
  assert.equal(result.state.error, 'Sign-in cancelled.');
  assert.equal(result.loginUrl, undefined);
  assert.equal(result.busy, false);
  assert.equal(f.controller.getConnection(), undefined);
  assert.equal(f.requestUrls.filter(url => url.endsWith('/device/cancel')).length, 1);
  f.fetch = undefined;
  await f.commands.get('studio.launchpadSignIn')();
  assert.equal(f.controller.getState().status, 'authenticated');
});

test('the login tab and account state distinguish device denial, expiry, timeout and invalid responses', async t => {
  const f = await fixture(t, { signedIn: false });
  await f.commands.get('studio.openLogin')();
  const login = f.panel;
  await login.message({ type: 'ready' });
  for (const [reason, expected] of [
    ['access_denied', 'Sign-in request was denied.'], ['expired_token', 'Sign-in request expired. Start again.'],
    ['timeout', 'The account server took too long to respond. Try again.'], ['invalid', 'The server returned an invalid response.'],
  ]) {
    f.fetch = url => {
      if (reason === 'timeout') throw new DOMException('request timed out', 'TimeoutError');
      if (reason === 'invalid') return Response.json({ errCode: 0, data: {} });
      if (url.endsWith('/device/token')) return Response.json({ errCode: 409, errMessage: reason });
    };
    await login.message({ type: 'login' });
    const result = login.webview.messages.at(-1);
    assert.equal(result.type, 'login-result');
    assert.equal(result.message, expected);
    assert.equal(result.state.error, expected);
    assert.equal(f.controller.getConnection(), undefined);
  }
});

test('signed-out account entrances reuse a separate login tab and settings cannot accept credentials', async t => {
  const f = await fixture(t, { signedIn: false });
  f.commands.get('studio.openSettings')({ section: 'account' });
  const settings = f.panel;
  await settings.message({ type: 'ready' });
  await settings.message({ type: 'login', serverUrl: 'http://127.0.0.1:7126', email: 'user@example.test', password: 'secret' });
  assert.equal(f.requests, 0);
  await settings.message({ type: 'open-login' });
  const login = f.panel;
  assert.notEqual(login, settings); assert.equal(login.type, 'studio.login');
  assert.equal(login.title, 'Sign In'); assert.equal(login.iconPath.id, 'sign-in');
  assert.equal(login.options.retainContextWhenHidden, false);
  assert.match(login.webview.html, /login-ui\.js/); assert.doesNotMatch(login.webview.html, /account-ui\.js|unsafe-inline/);
  await f.commands.get('studio.openLogin')(); assert.equal(f.panel, login);
  f.commands.get('studio.openAccount')(); assert.equal(f.panel, settings);
  f.commands.get('studio.openSettings')(); assert.equal(f.panel, settings);
  assert.equal(f.panels.length, 2);
});

test('the login serializer ignores persisted form data and keeps one login tab per window', async t => {
  const f = await fixture(t, { signedIn: false });
  const serializer = f.serializers.get('studio.login');
  const restored = f.vscode.window.createWebviewPanel('studio.login', 'Sign In', 1, {});
  await serializer.deserializeWebviewPanel(restored, { serverUrl: 'https://wrong.example', email: 'old@example.test', password: 'do-not-restore' });
  await restored.message({ type: 'ready' });
  assert.equal(restored.webview.messages.at(-1).state.serverUrl, 'http://127.0.0.1:7126');
  assert.doesNotMatch(JSON.stringify(restored.webview.messages), /do-not-restore|old@example/);
  const duplicate = f.vscode.window.createWebviewPanel('studio.login', 'Sign In', 1, {});
  await serializer.deserializeWebviewPanel(duplicate, {});
  assert.equal(duplicate.disposed, true); assert.equal(f.panel, restored);
  restored.dispose(); await f.commands.get('studio.openLogin')();
  assert.notEqual(f.panel, restored); assert.equal(f.panel.type, 'studio.login');
});

test('successful login updates the shared session and returns to the existing account settings tab', async t => {
  const f = await fixture(t, { signedIn: false });
  let deviceRequest;
  f.fetch = (url, options) => {
    if (url.endsWith('/device/start')) deviceRequest = JSON.parse(options.body);
  };
  f.commands.get('studio.openSettings')({ section: 'editor' }); const settings = f.panel;
  await f.commands.get('studio.openLogin')(); const login = f.panel;
  await login.message({ type: 'ready' });
  await login.message({ type: 'login', serverUrl: 'https://server.example.test' });
  assert.equal(deviceRequest.clientName, 'SteamHarness Studio');
  assert.equal(deviceRequest.source, 'desktop');
  assert.equal(deviceRequest.context.clientKind, 'studio');
  assert.equal(deviceRequest.context.channel, 'dev');
  assert.match(deviceRequest.context.state, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(login.disposed, true); assert.equal(f.panel, settings);
  assert.equal(settings.webview.messages.filter(message => message.type === 'settings-navigate').at(-1).state.section, 'account');
  assert.equal(f.controller.getState().status, 'authenticated');
  assert.equal(f.controller.getState().serverUrl, 'http://127.0.0.1:7126');
  assert.equal(f.writes.length, 0, 'Sign-in must not persist a separate server setting');
  assert.equal((await f.provider.getSessions([], {}))[0].accessToken, 'test-token');
  assert.doesNotMatch(JSON.stringify(f.messages), /fixture-password|test-token/);
  await f.commands.get('studio.openLogin')(); assert.equal(f.panel, settings); assert.equal(f.panels.length, 2);
});

test('a pending project action explains sign-in and resumes on the same server without opening Settings', async t => {
  const f = await fixture(t, { signedIn: false });
  const intent = 'Review upload for Demo';
  const waiting = f.controller.connectForAction(intent, new AbortController().signal);
  await until(() => f.panel?.type === 'studio.login'); const login = f.panel;
  await login.message({ type: 'ready' }); assert.equal(login.webview.messages.at(-1).actionMessage, intent);
  await login.message({ type: 'login' });
  assert.equal((await waiting).serverUrl, 'http://127.0.0.1:7126'); assert.equal(login.disposed, true);
  assert.ok(!f.panels.some(panel => panel.type === 'studio.settings'));
});

for (const cancel of ['close', 'cancel', 'abort']) test(`a ${cancel} ends the pending sign-in action`, async t => {
  const f = await fixture(t, { signedIn: false }); const controller = new AbortController();
  const waiting = f.controller.connectForAction('Upload Demo', controller.signal); await until(() => f.panel?.type === 'studio.login');
  if (cancel === 'close') f.panel.dispose(); else if (cancel === 'cancel') await f.panel.message({ type: 'cancel-login' }); else controller.abort();
  assert.equal(await waiting, undefined); assert.equal(f.controller.getConnection(), undefined);
});

test('desktop launchpad signs in, restores, and signs out across windows without using the keychain', async t => {
  const localStoragePath = await mkdtemp(path.join(tmpdir(), 'studio-account-'));
  let sessionWrites = 0;
  if (process.platform === 'win32') {
    const fs = require('node:fs/promises');
    const rename = fs.rename;
    t.mock.method(fs, 'rename', async (from, to) => {
      if (path.basename(path.dirname(to)) === 'account-sessions' && ++sessionWrites === 1) {
        throw Object.assign(new Error('Session file is temporarily locked'), { code: 'EPERM' });
      }
      return rename(from, to);
    });
  }
  try {
    const f = await fixture(t, { launchpad: true, localStoragePath });
    assert.equal(f.controller.getState().status, 'signed-out', 'Do not read the old OS-backed session');
    await f.commands.get('studio.openLogin')();
    await f.panel.message({ type: 'login' });
    assert.equal(f.controller.getState().status, 'authenticated');
    assert.equal(sessionWrites, process.platform === 'win32' ? 2 : 0);
    const other = await fixture(t, { launchpad: true, localStoragePath });
    assert.equal(other.controller.getConnection()?.accessToken, 'test-token');
    const directory = path.join(localStoragePath, 'account-sessions');
    const files = await readdir(directory);
    assert.equal(files.length, 1);
    if (process.platform !== 'win32') {
      assert.equal((await stat(directory)).mode & 0o777, 0o700);
      assert.equal((await stat(path.join(directory, files[0]))).mode & 0o777, 0o600);
    }

    await f.commands.get('studio.logout')();
    const deadline = Date.now() + 5000;
    while (other.controller.getConnection() && Date.now() < deadline) await delay(25);
    assert.equal(other.controller.getState().status, 'signed-out');
    assert.deepEqual(await readdir(directory), []);
    assert.deepEqual(f.secretReads, []);
    assert.deepEqual(other.secretReads, []);
  } finally { await rm(localStoragePath, { recursive: true, force: true }); }
});

for (const uiKind of [1, 2]) {
  test(`only a committed ${uiKind === 1 ? 'desktop' : 'web'} launchpad sign-in continues the selected guest folder`, async t => {
    const f = await fixture(t, { launchpad: true, signedIn: false, uiKind, workspaceFactory: owner => ({ owner }) });
    await f.controller.waitForWorkspaceAccount();
    const guest = f.controller.workspace(), actions = [];
    const execute = f.vscode.commands.executeCommand;
    f.vscode.commands.executeCommand = async (id, ...args) => {
      if (id !== 'studio.internalGetSignInFolder') return execute(id, ...args);
      actions.push(['capture', f.controller.workspace().owner]);
      return 'file:///documents';
    };
    f.controller.continueSignInFolder = (from, uri) => {
      assert.equal(from, guest);
      actions.push(['continue', f.controller.workspace().owner, uri]);
    };
    await f.commands.get('studio.launchpadSignIn')();
    const owner = f.controller.workspace().owner;
    assert.match(owner, /^[a-f0-9]{64}$/);
    await f.commands.get('studio.refreshAccount')();
    await f.commands.get('studio.launchpadSignIn')();
    const saved = f.saved.get(f.sessionKey);
    await f.commands.get('studio.logout')();
    f.saved.set(f.sessionKey, saved);
    f.secretChanged(f.sessionKey);
    await until(() => f.controller.getState().status === 'authenticated');
    assert.deepEqual(actions, [['capture', 'local'], ['continue', owner, 'file:///documents']]);
  });
}

for (const action of ['cancelled', 'superseded']) test(`a login ${action} while reading the guest selection cannot import into the next session`, async t => {
  const f = await fixture(t, { launchpad: true, signedIn: false, workspaceFactory: owner => ({ owner }) });
  await f.controller.waitForWorkspaceAccount();
  const reading = Promise.withResolvers(), selection = Promise.withResolvers();
  const execute = f.vscode.commands.executeCommand;
  f.vscode.commands.executeCommand = async (id, ...args) => {
    if (id !== 'studio.internalGetSignInFolder') return execute(id, ...args);
    reading.resolve();
    return selection.promise;
  };
  const continued = [];
  f.controller.continueSignInFolder = (...args) => continued.push(args);
  const login = f.commands.get('studio.launchpadSignIn')();
  await reading.promise;
  if (action === 'cancelled') {
    await f.commands.get('studio.logout')();
  } else {
    f.saved.set(f.sessionKey, JSON.stringify({ serverUrl: f.controller.getState().serverUrl, accessToken: 'other', user: f.profile }));
    f.secretChanged(f.sessionKey);
    await until(() => f.controller.getConnection()?.accessToken === 'other');
  }
  selection.resolve('file:///not-for-the-other-account');
  if (action === 'cancelled') await assert.rejects(login, { name: 'AbortError' });
  else await login;
  assert.ok(f.requestUrls.some(url => url.endsWith('/api/auth/logout')), 'the abandoned verified session was revoked');
  assert.deepEqual(continued, []);
});

test('hosts without a Studio protocol keep the standalone build channel and server', async t => {
  const f = await fixture(t, { uriScheme: 'vscode', buildChannel: 'main', signedIn: false });
  assert.equal(f.sessionKey, 'studio.project.account.main');
  assert.equal(f.controller.getState().serverUrl, publicServiceUrls('main').server);
});

for (const [host, buildChannel] of [['dev', 'main'], ['main', 'dev']]) {
  test(`${host} desktop keeps its history owner when a ${buildChannel} build replaces the extension`, async t => {
    const localStoragePath = await mkdtemp(path.join(tmpdir(), 'studio-channel-'));
    t.after(() => rm(localStoragePath, { recursive: true, force: true }));
    const initial = await fixture(t, { localStoragePath, connect: false });
    const servers = { dev: 'http://127.0.0.1:7126', main: publicServiceUrls('main').server };
    const sessions = new Map();
    for (const channel of ['dev', 'main']) {
      const key = `studio.project.account.${channel}`;
      const value = JSON.stringify({ serverUrl: servers[channel], accessToken: `test-${channel}`, apiKeyId: 'test-key', user: initial.profile });
      await initial.localSessions.store(key, value);
      sessions.set(key, value);
    }
    initial.close();
    const f = await fixture(t, { localStoragePath, uriScheme: studioProtocols[host], buildChannel,
      serverUrl: host === 'dev' ? servers.dev : undefined, workspaceFactory: owner => ({ owner }) });
    await f.controller.waitForWorkspaceAccount();
    const expected = createHash('sha256').update(JSON.stringify([servers[host], f.profile.userId])).digest('hex');
    assert.equal(f.controller.workspace().owner, expected);
    assert.equal(f.controller.getConnection()?.accessToken, `test-${host}`);
    assert.deepEqual(f.requestUrls, [`${servers[host]}/api/auth/me`]);
    for (const [key, value] of sessions) assert.equal(await f.localSessions.get(key), value);
    await f.commands.get('studio.logout')();
    assert.equal(f.controller.workspace().owner, 'local');
    assert.equal(await f.localSessions.get(`studio.project.account.${host}`), undefined);
    const other = `studio.project.account.${buildChannel}`;
    assert.equal(await f.localSessions.get(other), sessions.get(other));
  });
}

test('desktop sign-out survives a lost directory event without reading the OS keyring', async t => {
  const localStoragePath = await mkdtemp(path.join(tmpdir(), 'studio-missed-account-event-'));
  const fs = require('node:fs'), watch = fs.watch;
  t.mock.method(fs, 'watch', (file, ...args) => path.basename(file) === 'account-sessions'
    ? { on() {}, close() {} } : watch(file, ...args));
  try {
    const first = await fixture(t, {launchpad:true,localStoragePath});
    await first.commands.get('studio.openLogin')();
    await first.panel.message({type:'login'});
    const other = await fixture(t, {launchpad:true,localStoragePath});
    assert.equal(other.controller.getState().status,'authenticated');
    await first.commands.get('studio.logout')();
    const deadline = Date.now() + 5000;
    while (other.controller.getConnection() && Date.now() < deadline) await delay(25);
    assert.equal(other.controller.getState().status,'signed-out');
    await first.commands.get('studio.openLogin')();
    await first.panel.message({type:'login'});
    assert.equal(first.controller.getState().status,'authenticated');
    const third = await fixture(t, {launchpad:true,localStoragePath});
    await third.commands.get('studio.logout')();
    const nextDeadline = Date.now() + 5000;
    while (first.controller.getConnection() && Date.now() < nextDeadline) await delay(25);
    assert.equal(first.controller.getState().status,'signed-out');
    assert.deepEqual(other.secretReads,[]);
  } finally { await rm(localStoragePath,{recursive:true,force:true}); }
});

test('signed out model access opens normal login and reads no independent AI credential', async t => {
  const f = await fixture(t, { signedIn: false, connect: false });
  const key = 'studio.system-ai.dev.' + encodeURIComponent('http://127.0.0.1:7126');
  f.saved.set(key, JSON.stringify({ serverUrl: 'http://127.0.0.1:7126', accessToken: 'discarded-token' }));
  assert.equal(await f.controller.connectAi(), undefined);
  assert.equal(f.panel.title, 'Sign In');
  assert.equal(f.controller.getAiConnection(), undefined);
  assert.equal(f.saved.get(key), undefined);
  assert.ok(!f.secretReads.includes(key));
  assert.equal(f.requests, 0);
  await f.panel.message({ type: 'login' });
  assert.deepEqual(f.controller.getAiConnection(), f.controller.getConnection());
  assert.ok(f.controller.getAiConnection());
  assert.equal(f.commands.has('studio.disconnectSystemAi'), false);
});

const customModel = {
  id: 'custom', name: 'Custom', model: 'example-model', source: 'third-party',
  apiKind: 'openai-responses', baseUrl: 'https://example.test/v1', apiKey: 'test-custom-model-key',
};

test('two desktop profiles on one Server preserve separate sign-in and sign-out', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'studio-login-profiles-'));
  const started = [];
  t.after(async () => {
    for (const instance of started) instance.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const primary = await fixture(t, { signedIn: false, localStoragePath: path.join(directory, 'studio') });
  started.push(primary);
  const options = { signedIn: false, localStoragePath: path.join(directory, 'studio-review'), migrateLegacyModels: false,
    legacyModels: { version: 1, revision: 1, models: [customModel] } };
  const review = await fixture(t, options);
  started.push(review);
  review.profile.userId = 'review-user';
  review.fetch = url => url.endsWith('/device/token')
    ? Response.json({ errCode: 0, data: { accessToken: 'review-token', apiKey: { id: 'review-key' }, user: review.profile } }) : undefined;

  for (const instance of [primary, review]) {
    await instance.commands.get('studio.openLogin')();
    await instance.panel.message({ type: 'login' });
    const state = instance.controller.getState();
    assert.equal(state.status, 'authenticated', state.error);
  }
  assert.equal(primary.sessionKey, review.sessionKey);
  assert.notEqual(primary.controller.getAccountScopeKey(), review.controller.getAccountScopeKey());
  assert.equal(primary.controller.getConnection().serverUrl, review.controller.getConnection().serverUrl);
  assert.equal(review.controller.getConnection().accessToken, 'review-token');

  await review.controller.loadUserModels();
  assert.equal(review.controller.getUserAgentModels().length, 0);
  assert.deepEqual(review.secretReads, []);

  await primary.commands.get('studio.logout')();
  assert.equal(await primary.localSessions.get(primary.sessionKey), undefined);
  assert.equal(review.controller.getState().status, 'authenticated');
  review.close();
  const reopened = await fixture(t, options);
  started.push(reopened);
  reopened.profile = review.profile;
  await reopened.controller.connect();
  assert.equal(reopened.controller.getState().user.userId, 'review-user');
  assert.equal(reopened.controller.getConnection().accessToken, 'review-token');
});

test('project access retries, stale reads and individual revocations stay scoped to visible permissions', async t => {
  const localStoragePath = await mkdtemp(path.join(tmpdir(), 'studio-grants-'));
  t.after(() => rm(localStoragePath, { recursive: true, force: true, maxRetries: 3 }));
  const f = await fixture(t, { localStoragePath, signedIn: false });
  const row = { id: 'a'.repeat(64), name: 'Notes', directory: '/notes', capability: 'system', temporary: false };
  const grants = f.controller.grants;
  const results = () => f.messages.filter(message => message.type === 'project-grants');
  const revoked = [];
  let reads = 0;
  grants.list = async () => { reads++; throw new Error('offline'); };
  grants.revoke = async id => { revoked.push(id); throw new Error('offline'); };
  f.vscode.window.showErrorMessage = async message => { f.error = message; };
  f.commands.get('studio.openSettings')({ section: 'permissions' });
  await f.panel.message({ type: 'ready' });
  assert.equal(f.messages.find(message => message.type === 'settings').state.projectGrantsAvailable, true);
  assert.equal(results().length, 1);
  assert.equal(results()[0].rows, undefined);
  const retry = () => f.panel.message({ type: 'refresh-project-grants' });
  const revoke = (id = row.id) => f.panel.message({ type: 'revoke-project-grant', id });
  const delayed = Promise.withResolvers();
  grants.list = () => { reads++; return delayed.promise; };
  await retry();
  grants.list = async () => { reads++; return [row]; };
  await retry();
  delayed.resolve([]);
  await delayed.promise;
  assert.equal(results().length, 2);
  assert.deepEqual(results().at(-1).rows, [row]);
  await revoke('invalid');
  await revoke();
  assert.deepEqual(revoked, [row.id]);
  assert.equal(f.error, 'Could not revoke project access.');
  assert.equal(f.messages.find(message => message.type === 'project-grant-revoke-failed').id, row.id);
  const before = reads;
  f.panel.visible = false;
  await retry(); await revoke();
  f.panel.visible = true;
  await f.panel.message({ type: 'settings-view-state', state: { section: 'general' } });
  await retry(); await revoke();
  assert.equal(reads, before);
  assert.deepEqual(revoked, [row.id]);
});

test('Always allow, cross-window revocation and reopen never consult the OS keyring', async t => {
  const localStoragePath = await mkdtemp(path.join(tmpdir(), 'studio-grants-'));
  t.after(() => rm(localStoragePath,{recursive:true,force:true,maxRetries:3}));
  const options = {localStoragePath,signedIn:false};
  const first = await fixture(t,options), second = await fixture(t,options);
  const target = {id:'project',name:'Example',directory:path.join(localStoragePath,'example'),source:'source'};
  const signal = new AbortController().signal;
  first.vscode.window.showWarningMessage = async () => 'Always allow';
  assert.equal(await first.controller.grants.allows(target,'system',true,signal),true);
  const file=path.join(localStoragePath,'project-access/grants.json');
  const rows=JSON.parse(await readFile(file,'utf8'));
  assert.deepEqual(Object.keys(rows[0]).sort(),['capability','directory','id','name','owner']);
  if(process.platform!=='win32') assert.equal((await stat(file)).mode & 0o077,0);
  assert.equal(await second.controller.grants.allows(target,'system',false,signal),true);
  assert.equal(await second.controller.grants.allows(target,'custom',false,signal),false);
  const {promise:revoked,resolve} = Promise.withResolvers();
  const stop = first.controller.grants.watch(resolve,target);
  await second.controller.grants.revoke(rows[0].id);
  await Promise.race([revoked,delay(3000,undefined,{ref:false}).then(()=>assert.fail('Missing cross-window revocation'))]);
  stop();
  assert.equal(await first.controller.grants.allows(target,'system',false,signal),false);
  first.close(); second.close();
  const reopened=await fixture(t,options);
  assert.equal((await reopened.controller.grants.list()).length,0);
  for(const host of [first,second,reopened]) assert.deepEqual(host.secretReads,[]);
});

test('windows migrating the same project permission converge on one revocable grant', async t => {
  const localStoragePath = await mkdtemp(path.join(tmpdir(), 'studio-grant-migration-'));
  t.after(() => rm(localStoragePath, { recursive: true, force: true, maxRetries: 3 }));
  const options = { localStoragePath, signedIn: false };
  const previous = await fixture(t, options);
  const original = { id: 'notes', name: 'Notes', directory: '/notes', source: 'before' };
  const target = { ...original, source: 'stable', legacy: {directory: original.directory, source: original.source} };
  const ask = (host, project) => host.controller.grants.allows(project, 'system', false, new AbortController().signal);
  previous.vscode.window.showWarningMessage = async () => 'Always allow';
  assert.ok(await previous.controller.grants.allows(original, 'system', true, new AbortController().signal));
  previous.close();
  const first = await fixture(t, options), second = await fixture(t, options);
  const [stale] = await second.controller.grants.list();
  assert.deepEqual(await Promise.all([ask(first, target), ask(second, target), ask(first, target)]), [true, true, true]);
  const rows = await first.controller.grants.list();
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].id, stale.id);
  const { promise, resolve } = Promise.withResolvers();
  const stop = first.controller.grants.watch(resolve, target);
  await second.controller.grants.revoke(stale.id);
  assert.equal(await Promise.race([promise, delay(3000, undefined, { ref: false })]), 'system');
  stop();
  const reopened = await fixture(t, options);
  assert.equal(await ask(reopened, target), false);
  assert.equal((await reopened.controller.grants.list()).length, 0);
});

test('missed directory events cannot leave a stale model or a revoked grant in another window', async t => {
  const localStoragePath = await mkdtemp(path.join(tmpdir(), 'studio-settings-reconcile-'));
  const fs = require('node:fs'), watch = fs.watch;
  t.mock.method(fs, 'watch', (file, ...args) => ['user-models','project-access'].includes(path.basename(file))
    ? { on() {}, close() {} } : watch(file, ...args));
  const first = await fixture(t, { localStoragePath, signedIn: false });
  const other = await fixture(t, { localStoragePath, signedIn: false });
  t.after(async () => { first.close(); other.close(); await rm(localStoragePath, { recursive: true, force: true }); });
  first.controller.open({ section: 'models' });
  await first.message({ type: 'ready' });
  await Promise.all([first.controller.loadUserModels(), other.controller.loadUserModels()]);
  const target = { id: 'project', name: 'Example', directory: path.join(localStoragePath, 'example'), source: 'source' };
  const signal = new AbortController().signal;
  first.vscode.window.showWarningMessage = async () => 'Always allow';
  assert.ok(await first.controller.grants.allows(target, 'system', true, signal));
  assert.ok(await other.controller.grants.allows(target, 'system', false, signal));
  const [grant] = await first.controller.grants.list();
  const { promise: revoked, resolve } = Promise.withResolvers();
  const stop = other.controller.grants.watch(resolve, target);
  try {
    await first.message({ type: 'settings-models', requestId: 'save-model', revision: 0, action: 'save', model: customModel });
    await first.controller.grants.revoke(grant.id);
    await Promise.race([revoked, delay(5000, undefined, {ref: false}).then(() => assert.fail('Missed grant revocation'))]);
    const deadline = Date.now() + 5000;
    while (!other.controller.getUserAgentModels().length && Date.now() < deadline) await delay(25);
    assert.equal(other.controller.getUserAgentModels()[0]?.name, 'Custom');
    assert.equal(await other.controller.grants.allows(target, 'system', false, signal), false);
  } finally { stop(); }
});

test('launchpad and project settings share durable models even when their keychains are unavailable', async t => {
  const localStoragePath = await mkdtemp(path.join(tmpdir(), 'studio-desktop-models-'));
  const options = { localStoragePath, signedIn: false };
  const launchpad = await fixture(t, { ...options, launchpad: true });
  const project = await fixture(t, options);
  t.after(async () => { launchpad.close(); project.close(); await rm(localStoragePath, { recursive: true, force: true }); });
  await launchpad.controller.open({ section: 'models' });
  const view = launchpadSettingsView();
  launchpad.settingsProvider.resolveWebviewView(view, {}, { isCancellationRequested: false });
  await view.send({ type: 'ready' });
  project.controller.open({ section: 'models' });
  await project.message({ type: 'ready' });
  await Promise.all([launchpad.controller.loadUserModels(), project.controller.loadUserModels()]);

  const latest = messages => messages.findLast(message => message.type === 'settings-models')?.state;
  async function waitForRevision(messages, revision) {
    const deadline = Date.now() + 5000;
    while (latest(messages)?.revision !== revision && Date.now() < deadline) await delay(25);
    assert.equal(latest(messages)?.revision, revision);
    return latest(messages);
  }
  const save = (send, revision, action) => send({ type: 'settings-models', requestId: `edit-${revision}`, revision, ...action });

  await save(view.send, 0, { action: 'save', model: customModel });
  assert.equal((await waitForRevision(project.messages, 1)).entries[0].name, 'Custom');
  assert.equal(project.controller.getUserAgentModels()[0].apiKey, customModel.apiKey);

  await save(project.message, 1, { action: 'save', model: { ...customModel, name: 'Edited', apiKey: '' }, attributes: { maxTokens: 4096 } });
  const edited = await waitForRevision(view.messages, 2);
  assert.equal(edited.entries[0].name, 'Edited');
  assert.equal(edited.customModelAttributes.custom.maxTokens, 4096);

  await save(view.send, 2, { action: 'save', model: { ...customModel, id: 'second' } });
  await waitForRevision(project.messages, 3);
  await save(project.message, 2, { action: 'delete', id: 'custom' });
  assert.match(project.messages.at(-1).message, /another window/);
  await save(project.message, 3, { action: 'default', id: 'second' });
  assert.equal((await waitForRevision(view.messages, 4)).entries[0].id, 'second');
  await save(view.send, 4, { action: 'delete', id: 'second' });
  assert.deepEqual(Array.from((await waitForRevision(project.messages, 5)).entries, model => model.id), ['custom']);

  const directory = path.join(localStoragePath, 'user-models'), file = path.join(directory, 'models.json');
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.revision, 5);
  assert.equal(saved.defaultModelId, 'custom');
  assert.equal(saved.models[0].apiKey, customModel.apiKey);
  if (process.platform !== 'win32') {
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  }
  assert.ok(!JSON.stringify([view.messages, project.messages]).includes(customModel.apiKey));

  launchpad.close();
  project.close();
  const reopened = await fixture(t, options);
  await reopened.controller.loadUserModels();
  assert.equal(reopened.controller.getUserAgentModels()[0].name, 'Edited');
  assert.equal(reopened.controller.getUserAgentModelAttributes().custom.maxTokens, 4096);
  assert.deepEqual(reopened.secretReads, []);
});

test('desktop model migration preserves legacy settings and never restores a deleted model', async t => {
  const localStoragePath = await mkdtemp(path.join(tmpdir(), 'studio-desktop-model-migration-'));
  const legacyModels = { version: 1, revision: 8, models: [customModel, { ...customModel, id: 'second' }],
    defaultModelId: 'second', modelAttributes: { custom: { maxTokens: 4096 } } };
  const options = { localStoragePath, signedIn: false, legacyModels };
  const first = await fixture(t, options);
  t.after(async () => { first.close(); await rm(localStoragePath, { recursive: true, force: true }); });
  await first.controller.loadUserModels();
  const file = path.join(localStoragePath, 'user-models', 'models.json');
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), legacyModels);
  assert.equal(first.controller.getUserAgentModels()[0].id, 'second');
  first.controller.open({ section: 'models' });
  await first.message({ type: 'ready' });
  await first.message({ type: 'settings-models', requestId: 'delete-default', action: 'delete', id: 'second', revision: 8 });
  await first.message({ type: 'settings-models', requestId: 'delete-last', action: 'delete', id: 'custom', revision: 9 });
  first.close();

  const reopened = await fixture(t, options);
  await reopened.controller.loadUserModels();
  assert.equal(reopened.controller.getUserAgentModels().length, 0);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).revision, 10);
  assert.deepEqual(reopened.secretReads, []);
});

test('Studio Web polls for approval and signs in without requesting a desktop callback', async t => {
  const f = await fixture(t, { signedIn: false, uiKind: 2 });
  let deviceRequest;
  f.fetch = (url, options) => {
    if (url.endsWith('/device/start')) deviceRequest = JSON.parse(options.body);
  };
  await f.commands.get('studio.openLogin')(); const login = f.panel;
  await login.message({ type: 'ready' });
  await login.message({ type: 'login' });

  assert.equal(deviceRequest.clientName,'SteamHarness Studio Web'); assert.equal(deviceRequest.device.client,'studio-web');
  assert.match(deviceRequest.device.instanceId,/^[\da-f-]{36}$/); assert.equal(deviceRequest.context,undefined);
  assert.deepEqual(f.opened, ['http://127.0.0.1:7126/login/device?user_code=ABCD-1234']);
  assert.ok(f.requestUrls.some(url => url.endsWith('/device/token')));
  assert.equal(f.controller.getState().status, 'authenticated');
  assert.equal(login.disposed, true);
  assert.equal(f.panel.type, 'studio.settings');
});

test('the Web Launchpad restores and verifies a saved account without opening settings', async t => {
  const f = await fixture(t, { connect: false, launchpad: true, uiKind: 2 });
  await until(() => f.controller.getState().status === 'authenticated');
  assert.deepEqual(f.requestUrls, ['http://127.0.0.1:7126/api/auth/me']);
  assert.ok(f.executed.some(item => item.id === 'studio.internalUpdateAccountMenuState' && item.args[0].status === 'authenticated'));
  assert.equal(f.panels.length, 0);
});

test('failed login enables another attempt and the login panel cannot write settings', async t => {
  const f = await fixture(t, { signedIn: false });
  await f.commands.get('studio.openLogin')(); const login = f.panel;
  await login.message({ type: 'ready' });
  await login.message({ type: 'settings-update', key: 'editor.fontSize', value: 30, target: 'user' });
  assert.equal(f.writes.length, 0);
  f.fetch = async () => { throw new Error('Fixture login unavailable'); };
  const credentials = { type: 'login', serverUrl: 'http://127.0.0.1:7126' };
  await login.message(credentials);
  assert.equal(login.disposed, undefined);
  assert.equal(login.webview.messages.at(-1).type, 'login-result');
  assert.ok(login.webview.messages.at(-1).message); assert.equal(f.controller.getConnection(), undefined);
  f.fetch = undefined;
  await login.message(credentials);
  assert.equal(login.disposed, true); assert.equal(f.controller.getState().status, 'authenticated');
});

test('closing or recreating login during a request cannot submit twice or redirect a newer page', async t => {
  for (const recreate of [false, true]) {
    const f = await fixture(t, { signedIn: false });
    let release;
    f.fetch = url => url.endsWith('/api/auth/device/token') ? new Promise(resolve => { release = () => resolve(Response.json({ errCode: 0, data: { accessToken: 'test-token', apiKey: { id: 'test-key' }, user:f.profile } })); }) : undefined;
    await f.commands.get('studio.openLogin')(); const original = f.panel;
    await original.message({ type: 'ready' });
    const credentials = { type: 'login', serverUrl: 'http://127.0.0.1:7126' };
    const request = original.message(credentials); await until(() => release);
    if (!recreate) { original.dispose(); await f.commands.get('studio.openLogin')(); }
    const current = f.panel; await current.message({ type: 'ready' });
    assert.equal(current.webview.messages.at(-1).busy, true);
    const requests = f.requests; await current.message(credentials); assert.equal(f.requests, requests);
    release(); await request;
    assert.equal(current.disposed, undefined);
    assert.equal(f.panels.some(panel => panel.type === 'studio.settings'), false);
    assert.equal(current.webview.messages.at(-1).state.status, recreate ? 'authenticated' : 'error');
    assert.equal(current.webview.messages.some(message => message.type === 'login-result'), false);
    if (recreate) { await current.message({ type: 'open-account' }); assert.equal(current.disposed, true); assert.equal(f.panel.type, 'studio.settings'); }
    else assert.equal(f.controller.getConnection(),undefined);
  }
});

test('authentication requests wait on the login tab and closing settings does not cancel sign-in', async t => {
  const f = await fixture(t, { signedIn: false });
  f.commands.get('studio.openSettings')(); const settings = f.panel;
  let settled = false;
  const session = f.provider.createSession(['workflow']).finally(() => { settled = true; });
  await until(() => f.panel?.type === 'studio.login');
  const login = f.panel; assert.equal(login.type, 'studio.login');
  settings.dispose(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  const cancelled = assert.rejects(session, /Sign-in cancelled/);
  login.dispose(); await cancelled;
  const retry = f.provider.createSession(['workflow']); await until(() => f.panel !== login); const next = f.panel;
  await next.message({ type: 'login', serverUrl: 'http://127.0.0.1:7126' });
  assert.equal((await retry).account.id, 'user');
});

test('display language uses the native preference, validates modes, and reflects cancellation and failures', async t => {
  const f = await fixture(t);
  f.commands.get('studio.openSettings')();
  f.languagePreference = 'en';
  await f.message({ type: 'ready' });
  assert.equal(f.messages.filter(message => message.type === 'settings').at(-1).state.languagePreference, 'en');
  for (const value of ['zh-cn', 'en', 'system']) {
    await f.message({ type: 'settings-language', value });
    const response = f.messages.at(-1);
    assert.equal(response.type, 'settings-language-result'); assert.equal(response.value, value); assert.equal(response.message, undefined);
  }
  f.cancelLanguage = true;
  await f.message({ type: 'settings-language', value: 'zh-cn' });
  assert.equal(f.messages.at(-1).value, 'system');
  f.cancelLanguage = false; f.languageError = true;
  await f.message({ type: 'settings-language', value: 'en' });
  assert.equal(f.messages.at(-1).value, 'system'); assert.equal(f.messages.at(-1).message, 'Fixture language failure');
  const calls = f.executed.filter(call => call.id === 'studio.internalSetDisplayLanguage').length;
  for (const value of ['fr', undefined, { locale: 'zh-cn' }]) {
    await f.message({ type: 'settings-language', value });
    assert.equal(f.messages.at(-1).message, 'Unsupported display language.');
  }
  assert.equal(f.executed.filter(call => call.id === 'studio.internalSetDisplayLanguage').length, calls);
  assert.equal(f.writes.length, 0, 'Display language must not be written as an editor configuration key');
});

test('a reopened settings tab serializes language changes and discards the previous tab response', async t => {
  const f = await fixture(t);
  f.commands.get('studio.openSettings')(); await f.message({ type: 'ready' });
  const oldPanel = f.panel;
  let release;
  f.beforeLanguage = value => value === 'zh-cn' ? new Promise(resolve => { release = resolve; }) : undefined;
  const oldWrite = f.message({ type: 'settings-language', value: 'zh-cn' });
  await until(() => release);
  oldPanel.dispose(); f.commands.get('studio.openSettings')(); await f.message({ type: 'ready' });
  const newWrite = f.message({ type: 'settings-language', value: 'en' });
  release(); await Promise.all([oldWrite, newWrite]);
  assert.equal(oldPanel.webview.messages.some(message => message.type === 'settings-language-result'), false);
  const responses = f.panel.webview.messages.filter(message => message.type === 'settings-language-result');
  assert.equal(responses.length, 1); assert.equal(responses[0].value, 'en');
  assert.equal(f.languagePreference, 'en');
});

test('deserialization restores navigation only and publishes the existing account session', async t => {
  const f = await fixture(t);
  const panel = f.vscode.window.createWebviewPanel('studio.settings', 'Settings', 1, {});
  await f.serializer.deserializeWebviewPanel(panel, { section: 'about', query: '', scroll: 37, password: 'do-not-restore' });
  await f.message({ type: 'ready' });
  const route = f.messages.filter(message => message.type === 'settings-navigate').at(-1).state;
  assert.equal(route.section, 'about'); assert.equal(route.scroll, 37);
  assert.equal(f.messages.find(message => message.type === 'account').state.status, 'authenticated');
  assert.ok(!JSON.stringify(f.messages).includes('do-not-restore'));
});

test('preview progress in Settings stays with the requesting page', async t => {
  const f = await fixture(t);
  f.commands.get('studio.openSettings')({ section: 'editor' });
  await f.message({ type: 'ready' });
  const execute = f.vscode.commands.executeCommand, pending = Promise.withResolvers();
  let report;
  f.vscode.commands.executeCommand = async (id, ...args) => {
    if (id !== 'studio.internalStoreExtension') return execute(id, ...args);
    if (args[0].action === 'list') return { items: [] };
    report = args[1];
    return pending.promise;
  };
  const result = f.message({ type: 'settings-previews', requestId: 8, action: 'preview' });
  await until(() => report);
  report('Downloading preview 27%');
  await f.message({ type: 'ready' });
  report('Installing preview...');
  pending.resolve(true);
  await result;
  const updates = f.messages.filter(message => message.type.startsWith('settings-previews-'));
  assert.equal(updates.length, 1);
  assert.equal(updates[0].requestId, 8);
  assert.equal(updates[0].label, 'Downloading preview 27%');
});

test('settings save acknowledgements contain the persisted snapshot for the current scope', async t => {
  const f = await fixture(t);
  f.commands.get('studio.openSettings')({ section: 'editor' });
  await f.message({ type: 'ready' });
  let release;
  f.beforeWrite = () => new Promise(resolve => { release = resolve; });
  const saving = f.message({ type: 'settings-update', key: 'editor.fontSize', value: 24, target: 'workspace' });
  await until(() => release);
  await f.message({ type: 'settings-target', target: 'workspace' });
  release(); await saving;
  const saved = f.messages.filter(message => message.type === 'settings-saved').at(-1);
  assert.equal(saved.target, 'workspace'); assert.equal(saved.state.target, 'workspace');
  const font = saved.state.items.find(item => item.key === 'editor.fontSize');
  assert.equal(font.value, 24); assert.equal(font.configured, true);
  assert.equal(f.user['editor.fontSize'], undefined); assert.equal(f.workspace['editor.fontSize'], 24);
});

test('settings failures return a current snapshot without writing invalid configuration', async t => {
  const f = await fixture(t);
  f.commands.get('studio.openSettings')({ section: 'editor' });
  await f.message({ type: 'ready' });
  for (const request of [
    { key: 'editor.fontSize', value: -1, target: 'user' },
    { key: 'studio.terminal.name', value: 'New name', target: 'workspace' },
    { key: 'unknown.setting', value: true, target: 'user' },
  ]) {
    await f.message({ type: 'settings-update', ...request });
    const failure = f.messages.filter(message => message.type === 'settings-error').at(-1);
    assert.equal(failure.key, request.key); assert.equal(failure.target, request.target);
    assert.ok(failure.message); assert.equal(failure.state.items.find(item => item.key === 'editor.fontSize').value, 14);
  }
  f.beforeWrite = async () => { throw new Error('Fixture storage failure'); };
  await f.message({ type: 'settings-update', key: 'editor.fontSize', value: 18, target: 'user' });
  const failure = f.messages.filter(message => message.type === 'settings-error').at(-1);
  assert.equal(failure.message, 'Fixture storage failure');
  assert.equal(failure.state.items.find(item => item.key === 'editor.fontSize').value, 14);
  assert.equal(f.writes.length, 1); assert.equal(f.user['editor.fontSize'], undefined);
});

test('closing and reopening settings cannot deliver an old save acknowledgement to the new tab', async t => {
  const f = await fixture(t);
  f.commands.get('studio.openSettings')({ section: 'editor' });
  const oldPanel = f.panel;
  await f.message({ type: 'ready' });
  let release;
  f.beforeWrite = ({ value }) => value === 18 ? new Promise(resolve => { release = resolve; }) : undefined;
  const oldSave = f.message({ type: 'settings-update', key: 'editor.fontSize', value: 18, target: 'user' });
  await until(() => release);
  oldPanel.dispose();
  f.commands.get('studio.openSettings')({ section: 'editor' });
  const newPanel = f.panel;
  assert.notEqual(newPanel, oldPanel);
  await f.message({ type: 'ready' });
  const newSave = f.message({ type: 'settings-update', key: 'editor.fontSize', value: 20, target: 'user' });
  release(); await Promise.all([oldSave, newSave]);
  assert.equal(oldPanel.webview.messages.some(message => message.type === 'settings-saved'), false);
  const saved = newPanel.webview.messages.filter(message => message.type === 'settings-saved');
  assert.equal(saved.length, 1); assert.equal(saved[0].state.items.find(item => item.key === 'editor.fontSize').value, 20);
  assert.deepEqual(f.writes.map(write => write.value), [18, 20]);
});

test('recreating a hidden webview cannot acknowledge a save from its previous page', async t => {
  const f = await fixture(t);
  f.commands.get('studio.openSettings')({ section: 'editor' });
  await f.message({ type: 'ready' });
  let release;
  f.beforeWrite = ({ value }) => value === 18 ? new Promise(resolve => { release = resolve; }) : undefined;
  const oldSave = f.message({ type: 'settings-update', key: 'editor.fontSize', value: 18, target: 'user' });
  await until(() => release);
  // retainContextWhenHidden is false: the same panel sends ready from its new page.
  await f.message({ type: 'ready' });
  const newSave = f.message({ type: 'settings-update', key: 'editor.fontSize', value: 20, target: 'user' });
  release(); await Promise.all([oldSave, newSave]);
  const saved = f.messages.filter(message => message.type === 'settings-saved');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].state.items.find(item => item.key === 'editor.fontSize').value, 20);
});

test('explicit verification refreshes the native authentication avatar', async t => {
  const f = await fixture(t);
  assert.equal((await f.provider.getSessions([], {}))[0].account.icon.toString(), f.profile.avatarUrl);
  const connection = JSON.stringify(f.controller.getConnection());
  f.focus(false);
  f.profile = { ...f.profile, avatarUrl: 'data:image/webp;base64,bmV3' };
  f.focus(true);
  assert.notEqual(f.controller.getState().user.avatarUrl, f.profile.avatarUrl);
  await f.commands.get('studio.refreshAccount')();
  assert.equal((await f.provider.getSessions([], {}))[0].account.icon.toString(), f.profile.avatarUrl);
  assert.equal(f.sessions.at(-1).changed[0].account.icon.toString(), f.profile.avatarUrl);
  assert.equal(JSON.stringify(f.controller.getConnection()), connection);
});

test('project account button, menu and session changes share the uploaded or generated avatar', async t => {
  const f = await fixture(t, { connect: false });
  const readMenu = f.commands.get('studio.internalGetAccountMenuState');
  const refresh = f.commands.get('studio.refreshAccount');
  const avatar = async () => {
    const [session] = await f.provider.getSessions([], {});
    const uri = session.account.icon?.toString();
    assert.equal(uri, readMenu().avatarUrl);
    assert.equal(uri, (f.sessions.at(-1).added[0] ?? f.sessions.at(-1).changed[0]).account.icon.toString());
    return uri;
  };
  const upload = f.profile.avatarUrl;
  f.profile.avatarUrl = undefined;
  await refresh();
  const generated = await avatar();
  assert.match(generated, /^data:image\/svg\+xml,/);
  assert.equal(f.controller.getState().user.avatarUrl, undefined, 'the display fallback is not saved as an upload');
  f.profile.avatarUrl = upload; await refresh(); assert.equal(await avatar(), upload);
  f.profile.avatarUrl = undefined; await refresh(); assert.equal(await avatar(), generated);
  await f.commands.get('studio.logout')();
  assert.equal((await f.provider.getSessions([], {})).length, 0);
  assert.equal(readMenu().avatarUrl, undefined);
});

test('both editions leave saved project credentials unread during local startup and settings', async t => {
  for (const platform of [false, true]) {
    const f = await fixture(t, { platform, connect: false });
    f.commands.get('studio.openSettings')({ section: 'general' });
    await f.message({ type: 'ready' });
    f.focus(false); f.focus(true); f.poll();
    assert.equal(f.requests, 0);
    assert.deepEqual(f.secretReads.filter(key => key !== 'studio.agent.models'), []);
    assert.equal(f.intervals.size, 0);
    assert.equal(f.commands.has('studio.openLogin'), platform);
    assert.equal(f.commands.has('studio.openAccount'), platform);
    if (platform) {
      assert.equal((await f.provider.getSessions([], {})).length, 0);
      await f.commands.get('studio.refreshAccount')();
      assert.equal(f.requests, 1);
      assert.equal((await f.provider.getSessions([], {}))[0].accessToken, 'test-token');
    }
  }
});

test('account actions use fixed Server routes and copy account fields selected by the host', async t => {
  const f = await fixture(t);
  f.controller.open();
  await f.message({ type: 'ready' });
  assert.equal(f.messages.find(message => message.type === 'account-sections').states.length, 0);
  assert.ok(f.panel.webview.html.includes("default-src 'none'"));
  assert.ok(!f.panel.webview.html.includes('unsafe-inline'));
  await f.message({ type: 'open-profile', url: 'https://untrusted.example' });
  await f.message({ type: 'open-sessions' });
  await f.message({ type: 'copy', field: 'userId', value: 'test-token' });
  await f.message({ type: 'copy', field: 'accessToken' });
  await f.message({ type: 'copy', field: 'serverUrl' });
  assert.deepEqual(f.opened, ['http://127.0.0.1:7126/settings/profile', 'http://127.0.0.1:7126/settings/devices']);
  assert.deepEqual(f.copied, ['user']);
  f.controller.dispose();
  await f.message({ type: 'copy', field: 'email' });
  await f.message({ type: 'open-profile' });
  assert.equal(f.copied.length, 1);
  assert.equal(f.opened.length, 2);
});

test('sign out immediately clears contributed content even when a section refresh is pending', async t => {
  const f = await fixture(t, { connect: false });
  await f.controller.connectAi();
  let release, signal;
  f.controller.registerSectionProvider({ id: 'example', title: 'Example', load: (_connection, abort) => {
    signal = abort;
    return new Promise(resolve => { release = resolve; });
  } });
  f.controller.open(); await f.message({ type: 'ready' });
  const refreshing = f.message({ type: 'refresh-sections' });
  await until(() => release);
  await f.commands.get('studio.logout')();
  assert.equal(f.controller.getState().status, 'signed-out');
  assert.equal(signal.aborted, true);
  release([{ id: 'old', title: 'Old account data' }]);
  await refreshing;
  assert.ok(!f.messages.filter(message => message.type === 'account-sections').at(-1).states.some(state => state.sections.some(section => section.id === 'old')));
  assert.ok(!JSON.stringify(f.messages).includes('test-token'));
});

for (const serverUrl of ['http://localhost:7126', 'https://launch.example.test/services']) {
  test(`account and System AI use the startup Server ${serverUrl} without an address prompt`, async t => {
    const f = await fixture(t, { signedIn: false, serverUrl });
    const normalized = serverUrl.replace('localhost', '127.0.0.1');
    assert.equal(f.controller.getState().serverUrl, normalized);
    await f.commands.get('studio.openLogin')();
    await f.panel.message({ type: 'login', serverUrl: 'https://untrusted.example.test' });
    assert.equal(f.controller.getState().serverUrl, normalized);
    await f.vscode.workspace.getConfiguration('studio').update('project.serverUrl', 'https://other.example.test', 1);
    const otherKey = 'studio.system-ai.dev.' + encodeURIComponent('https://other.example.test');
    f.saved.set(otherKey, JSON.stringify({ serverUrl: 'https://other.example.test', accessToken: 'other-server-token' }));
    assert.equal((await f.controller.connectAi()).serverUrl, normalized);
    assert.equal(f.controller.getState().status, 'authenticated');
    assert.ok(f.requestUrls.every(url => url.startsWith(`${normalized}/`)), 'Both sign-ins stay on the startup Server');
    assert.ok(!f.secretReads.includes(otherKey), 'Credentials from another Server must not be read');
    assert.equal(f.writes.length, 1, 'Only the simulated legacy settings change writes a setting');
  });
}

test('System AI reuses the verified Studio identity', async t => {
  const f = await fixture(t);
  assert.equal(f.controller.getAiConnection().accessToken, 'test-token');
  assert.equal((await f.controller.connectAi()).accessToken, 'test-token');
  assert.equal(f.opened.length, 0);
});

test('an explicit System AI request shares the cold Studio session restore', async t => {
  const f = await fixture(t, { connect: false });
  const [first, second] = await Promise.all([f.controller.connectAi(), f.controller.connectAi()]);
  assert.equal(first?.accessToken, 'test-token');
  assert.equal(second?.accessToken, 'test-token');
  assert.deepEqual(f.requestUrls, ['http://127.0.0.1:7126/api/auth/me']);
  assert.equal(f.opened.length, 0);
});

test('account hover reads only the verified billing provider, without opening settings or republishing menu state', async t => {
  const f = await fixture(t);
  const menu = f.commands.get('studio.internalGetAccountMenuState');
  const read = f.commands.get('studio.internalGetAccountBilling');
  assert.equal(menu().billingScope, undefined);
  const snapshot = { balance: '$7.25', plans: [] };
  let calls = 0, release;
  const provider = f.controller.registerSectionProvider({
    id: 'system-ai', title: 'AI', load: async () => assert.fail('Hover should not request the whole account page'),
    async loadBillingPreview(connection, signal) {
      assert.equal(connection.accessToken, 'test-token');
      assert.equal(signal.aborted, false);
      if (++calls === 1) await new Promise(resolve => { release = resolve; });
      if (calls === 3) throw new Error('private provider body');
      return snapshot;
    },
  });
  const scope = menu().billingScope;
  assert.ok(scope);
  assert.equal(await read('different'), undefined);
  assert.equal(await read(), undefined);
  assert.equal(calls, 0);
  const before = f.executed.length;
  const first = read(scope), second = read(scope);
  assert.equal(calls, 1);
  release();
  for (const result of await Promise.all([first, second, read(scope)])) {
    assert.equal(result.balance, snapshot.balance);
    assert.equal('separateAccount' in result, false);
  }
  assert.equal((await read(scope)).balance, snapshot.balance);
  assert.equal(calls, 1);
  await read(scope, true);
  assert.equal(calls, 2);
  assert.equal(JSON.stringify(await read(scope, true)), '{"unavailable":true}');
  assert.equal((await read(scope)).balance, snapshot.balance);
  assert.equal(calls, 4);
  assert.equal(f.executed.length, before);
  assert.equal(f.panels.length, 0);
  f.focus(false); f.focus(true);
  assert.equal(calls, 4, 'Focus alone does not fetch billing');
  await read(scope);
  assert.equal(calls, 5, 'After a purchase the next hover reads a fresh snapshot');
  assert.doesNotMatch(JSON.stringify(menu()), /7\.25|test-token|private provider/);
  provider.dispose();
  assert.equal(await read(scope), undefined);
  assert.equal(menu().billingScope, undefined);
});

test('sign-out cancels a late usage hover and never returns old balance data', async t => {
  const f = await fixture(t);
  let release, signal;
  f.controller.registerSectionProvider({
    id: 'system-ai', title: 'AI', load: async () => [],
    loadBillingPreview: async (_, abort) => {
      signal = abort;
      await new Promise(resolve => { release = resolve; });
      return { balance: '$99.99', plans: [] };
    },
  });
  const menu = f.commands.get('studio.internalGetAccountMenuState');
  const read = f.commands.get('studio.internalGetAccountBilling');
  const scope = menu().billingScope;
  const pending = read(scope);
  await f.commands.get('studio.logout')();
  assert.ok(signal.aborted);
  release();
  assert.equal(await pending, undefined);
  assert.equal(menu().billingScope, undefined);
  assert.equal(await read(scope), undefined);
});

test('the account tab loads billing without sending a session to unrelated settings providers', async t => {
  const f = await fixture(t);
  const reads = [];
  for (const id of ['plugin', 'system-ai']) {
    f.controller.registerSectionProvider({ id, title: id, load: async () => { reads.push(id); return []; } });
  }
  f.controller.open({ section: 'account' });
  await until(() => reads.length);
  assert.deepEqual(reads, ['system-ai'], 'Start billing for the verified account while the webview is mounting');
  await f.message({ type: 'ready' });
  assert.deepEqual(reads, ['system-ai']);
  await f.message({ type: 'refresh-sections', providerId: 'system-ai' });
  assert.deepEqual(reads, ['system-ai', 'system-ai']);
  await f.message({ type: 'settings-view-state', state: { section: 'provider:plugin' } });
  await until(() => reads.includes('plugin'));
  assert.deepEqual(reads, ['system-ai', 'system-ai', 'plugin']);
});

test('billing notifications refresh the current account before navigating to its billing section', async t => {
  const f = await fixture(t);
  let reads = 0, previousSignal;
  const beforeReceipt = Promise.withResolvers();
  f.controller.registerSectionProvider({ id: 'system-ai', title: 'System AI', load: async (_connection, signal) => {
    if (++reads === 1) {
      previousSignal = signal;
      return beforeReceipt.promise;
    }
    return [{ id: 'overview', title: 'Updated balance' }];
  } });
  f.controller.open({ section: 'account' }, false);
  await until(() => reads === 1);
  await f.controller.openNotificationSettings('overview');
  assert.equal(previousSignal.aborted, true);
  await f.message({ type: 'ready' });
  assert.equal(f.messages.filter(message => message.type === 'settings-navigate').at(-1).state.reveal, 'overview');
  await until(() => f.messages.some(message => message.type === 'account-sections' &&
    message.states.some(provider => provider.sections[0]?.title === 'Updated balance')));
  beforeReceipt.resolve([{ id: 'overview', title: 'Old balance' }]);
  await delay(0);
  assert.equal(reads, 2, 'Opening the settings surface joins the new billing read');
  assert.ok(!f.messages.some(message => message.type === 'account-sections' &&
    message.states.some(provider => provider.sections[0]?.title === 'Old balance')));
  // A normal settings open never reuses a transient billing destination.
  await f.commands.get('studio.openSettings')({ section: 'account' });
  assert.equal(f.messages.filter(message => message.type === 'settings-navigate').at(-1).state.reveal, undefined);
});

test('Models can claim the signed-in welcome pack only from a visible eligible settings page', async t => {
  const f = await fixture(t);
  const offer = { revision: 2, model: 'deepseek-flash', modelName: 'DeepSeek Flash', quotaUsd: 10, days: 30,
    claimBy: new Date(Date.now() + 86_400_000).toISOString(), prompted: false };
  let claims = 0;
  f.fetch = (url, options) => {
    if (url.endsWith('/api/ai/welcome-pack')) return Response.json({ errCode: 0, data: { offer } });
    if (!url.endsWith('/api/ai/welcome-pack/claim')) return;
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    assert.deepEqual(JSON.parse(options.body), { revision: offer.revision });
    claims++;
    return Response.json({ errCode: 0, data: { claimed: true, model: offer.model } });
  };
  f.vscode.window.showInformationMessage = async () => undefined;
  await f.controller.welcomePack.sync();
  f.controller.open({ section: 'general' });
  await f.message({ type: 'ready' });
  const offerMessages = () => f.messages.filter(message => message.type === 'welcome-pack');
  const { scope, revision } = offerMessages().at(-1).banner;
  const request = { type: 'welcome-pack-claim', scope, revision };
  await f.message(request);
  await f.message({ type: 'settings-view-state', state: { section: 'models' } });
  f.panel.visible = false;
  await f.message(request);
  f.panel.visible = true;
  await f.message({ ...request, scope: 'another-user' });
  assert.equal(claims, 0);
  await Promise.all([f.message(request), f.message(request)]);
  assert.equal(claims, 1);
  assert.ok(offerMessages().some(message => message.banner?.busy));
  assert.equal(offerMessages().at(-1).banner, undefined);
});

test('Manage AI account only opens settings when there is no saved login', async t => {
  const f = await fixture(t, { signedIn: false });
  const section = 'account';
  f.controller.registerSectionProvider({ id: 'system-ai', title: 'System AI', load: async () => [] });
  f.controller.open({ section: 'models' }); await f.message({ type: 'ready' });
  await f.message({ type: 'settings-models-account' });
  await until(() => f.messages.some(message => message.type === 'settings-navigate' && message.state.section === section));
  assert.equal(f.requestUrls.some(url => url.endsWith('/device/start')), false);
  assert.equal(f.opened.length, 0);
});

for (const entry of ['select', 'open', 'restore']) {
  test(`System AI restores the saved Studio session on ${entry} and loads without another sign-in`, async t => {
    const f = await fixture(t, { connect: false });
    let loads = 0;
    f.controller.registerSectionProvider({ id: 'system-ai', title: 'System AI', load: async connection => {
      ++loads;
      assert.equal(connection.accessToken, 'test-token');
      return [{ id: 'usage', title: 'Usage' }];
    } });
    const section = entry === 'restore' ? 'provider:system-ai' : 'account';
    if (entry === 'restore') {
      const panel = f.vscode.window.createWebviewPanel('studio.settings', 'Settings', 1, {});
      await f.serializer.deserializeWebviewPanel(panel, { section });
    } else f.controller.open({ section: entry === 'select' ? 'general' : section });
    await f.message({ type: 'ready' });
    if (entry === 'select') {
      assert.equal(f.requests, 0);
      await f.message({ type: 'settings-view-state', state: { section } });
    }
    const latest = type => f.messages.filter(message => message.type === type).at(-1);
    await until(() => latest('account-sections')?.states[0]?.sections.length === 1);
    assert.equal(latest('account').state.status, 'authenticated');
    assert.equal(latest('account').state.aiConfigured, true, 'The live auth event publishes the resolved AI state');
    assert.deepEqual(f.requestUrls, ['http://127.0.0.1:7126/api/auth/me']);
    assert.equal(f.opened.length, 0);

    let finish;
    f.fetch = () => new Promise(resolve => { finish = resolve; });
    const refresh = f.commands.get('studio.refreshAccount')();
    await until(() => finish);
    assert.equal(latest('account').state.status, 'checking');
    assert.equal(latest('account').state.aiConfigured, true);
    assert.equal(latest('account-sections').states[0].sections[0].id, 'usage');
    finish(); await refresh;
    assert.equal(latest('account').state.aiConfigured, true);
    assert.equal(loads, 1, 'Re-verifying the same session does not discard or reload usage');
    assert.doesNotMatch(JSON.stringify(f.messages), /test-token/);
  });
}

test('opening System AI while signed out does not start a login in the browser', async t => {
  const f = await fixture(t, { signedIn: false });
  f.controller.registerSectionProvider({ id: 'system-ai', title: 'System AI', load: async () => assert.fail('No account to load') });
  f.controller.open({ section: 'provider:system-ai' });
  await f.message({ type: 'ready' });
  const latest = () => f.messages.filter(message => message.type === 'account').at(-1)?.state;
  await until(() => f.secretReads.some(key => key.startsWith('studio.project.account')) && latest()?.status === 'signed-out');
  assert.equal(latest().aiConfigured, false);
  assert.equal(f.requests, 0);
  assert.equal(f.opened.length, 0);
});

test('a different remembered AI login never takes over model, billing or grant identity', async t => {
  const f = await fixture(t, { connect: false });
  const key = 'studio.system-ai.dev.' + encodeURIComponent('http://127.0.0.1:7126');
  f.saved.set(key, JSON.stringify({ serverUrl: 'http://127.0.0.1:7126', accessToken: 'other-token' }));
  await f.controller.connectAi();
  assert.equal(f.controller.getAiConnection().accessToken, 'test-token');
  const owner = f.controller.grantOwner();
  assert.deepEqual(JSON.parse(owner).slice(-2), [null, null]);
  f.secretChanged(key);
  assert.equal(f.controller.grantOwner(), owner);
  assert.equal(f.controller.getState().billingAccount, undefined);
  await f.commands.get('studio.logout')();
  assert.equal(f.controller.getAiConnection(), undefined);
  assert.doesNotMatch(JSON.stringify(f.messages), /other-token/);
});

test('retry after a temporary account verification failure does not open browser sign-in', async t => {
  const f = await fixture(t, { connect: false });
  f.fetch = async () => { throw new Error('Network unavailable'); };
  f.controller.registerSectionProvider({ id: 'system-ai', title: 'System AI', load: async () => [{ id: 'usage', title: 'Usage' }] });
  f.controller.open({ section: 'provider:system-ai' });
  await f.message({ type: 'ready' });
  const latest = type => f.messages.filter(message => message.type === type).at(-1);
  await until(() => latest('account')?.state.status === 'error');
  assert.equal(latest('account').state.aiConfigured, false);
  f.fetch = undefined;
  await f.message({ type: 'retry-system-ai' });
  await until(() => latest('account-sections')?.states[0]?.sections.length === 1);
  assert.equal(latest('account').state.aiConfigured, true);
  assert.equal(f.requests, 2);
  assert.equal(f.opened.length, 0);
});

test('a saved Launchpad account reconnects on focus without opening browser sign-in', async t => {
  const f = await fixture(t, { connect: false, launchpad: true, workspaceFactory: owner => ({ owner }),
    startupFetch: () => { throw new Error('Network unavailable'); } });
  const read = f.commands.get('studio.internalGetAccountMenuState');
  await until(() => read().status === 'error');
  const cached = read();
  assert.equal(cached.hasAccount, true);
  assert.equal(f.controller.getConnection(), undefined);
  await assert.rejects(f.commands.get('studio.launchpadSignIn')(), /Cannot connect to SteamHarness Server/);
  assert.ok(f.requestUrls.every(url => url.endsWith('/api/auth/me')));
  assert.deepEqual(f.opened, []);

  const count = f.requests;
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  f.fetch = () => wait;
  f.focus(false); f.focus(true);
  await until(() => read().status === 'checking');
  f.focus(false); f.focus(true);
  try {
    assert.equal(read().name, cached.name);
    assert.equal(f.controller.getConnection(), undefined);
    assert.equal(f.requests, count + 1);
  } finally { release(); }
  await until(() => read().status === 'authenticated');
  assert.equal(read().scopeKey, cached.scopeKey);
  assert.equal(f.controller.getConnection().accessToken, 'test-token');
  assert.deepEqual(f.opened, []);

  f.fetch = () => Response.json({ errCode: 401 }, { status: 401 });
  await f.commands.get('studio.refreshAccount')();
  assert.deepEqual([read().status, read().hasAccount, read().email, read().avatarUrl], ['expired', false, undefined, undefined]);
  assert.equal(f.controller.getConnection(), undefined);
});

test('the avatar menu exposes only public profile data and refreshes both the menu and authentication avatar', async t => {
  const f = await fixture(t);
  let sectionLoads = 0;
  f.controller.registerSectionProvider({ id: 'optional', title: 'Optional', load: async () => { sectionLoads++; return []; } });
  const read = f.commands.get('studio.internalGetAccountMenuState');
  const initial = read();
  const local = await fixture(t, { platform: false, connect: false });
  assert.equal(local.commands.get('studio.internalGetAccountMenuState')().localProfile, true);
  assert.equal(local.requests, 0, 'reading local notification scope must not connect to the Server');
  assert.equal(initial.name, 'User');
  assert.match(initial.scopeKey, /^[a-f\d]{64}$/);
  assert.equal(f.controller.getStoreScopeKey(), initial.scopeKey);
  const other = await fixture(t, {serverUrl: 'https://second.example.test'});
  assert.notEqual(other.commands.get('studio.internalGetAccountMenuState')().scopeKey, initial.scopeKey);
  assert.equal(initial.labels.profile, 'Personal Information');
  assert.doesNotMatch(JSON.stringify(initial), /test-token|test-key|private-token|private\.example|aiConfigured|serverUrl|aiServerUrl|127\.0\.0\.1/);
  for (const status of f.statuses) {
    assert.doesNotMatch(`${status.tooltip} ${status.accessibilityInformation.label}`, /127\.0\.0\.1|https?:/);
  }
  f.profile = { ...f.profile, displayName: 'Updated User', avatarUrl: 'data:image/webp;base64,bmV3' };
  await f.commands.get('studio.refreshAccount')();
  assert.equal(sectionLoads, 0, 'Refreshing the avatar menu must not load optional account sections');
  assert.equal(read().name, 'Updated User');
  assert.equal(read().scopeKey, initial.scopeKey);
  assert.equal((await f.provider.getSessions([], {}))[0].account.icon.toString(), f.profile.avatarUrl);
  assert.deepEqual(f.executed.filter(command => command.id === 'studio.internalUpdateAccountMenuState').at(-1).args[0], read());
  await f.commands.get('studio.logout')();
  assert.equal(read().hasAccount, false);
  assert.equal(read().scopeKey, undefined);
  assert.match(read().storeScopeKey, /^[a-f\d]{64}$/);
  assert.equal(f.controller.getStoreScopeKey(), read().storeScopeKey);
  await other.commands.get('studio.logout')();
  assert.notEqual(other.commands.get('studio.internalGetAccountMenuState')().storeScopeKey, read().storeScopeKey);
  assert.equal(local.commands.get('studio.internalGetAccountMenuState')().storeScopeKey, undefined);
  assert.equal(read().email, undefined);
  assert.equal(read().avatarUrl, undefined);
});


test('the desktop library restores its local owner while verification is pending and after a network failure', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'studio-local-library-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const initial = await fixture(t, { localStoragePath: directory, connect: false });
  const serverUrl = 'http://127.0.0.1:7126', userId = initial.profile.userId;
  const saved = JSON.stringify({ serverUrl, accessToken: 'test-token', apiKeyId: 'test-key', user: initial.profile, expiresAt: '2099-01-01T00:00:00Z' });
  await initial.localSessions.store(initial.sessionKey, saved);
  let reject, calls = 0;
  const f = await fixture(t, { localStoragePath: directory, connect: false, launchpad: true, workspaceFactory: owner => ({ owner }),
    startupFetch: url => { if (url.endsWith('/api/auth/me')) { calls++; return new Promise((_resolve, no) => { reject = no; }); } } });
  await until(() => !!reject);
  await f.controller.waitForWorkspaceAccount();
  const expected = createHash('sha256').update(JSON.stringify([serverUrl, userId])).digest('hex');
  assert.equal(f.controller.workspaceRestoring, false);
  const local = f.controller.workspace(); assert.equal(local.owner, expected);
  assert.equal(f.controller.getConnection(), undefined); assert.equal(f.controller.getAccountScopeKey(), undefined);
  reject(new Error('offline')); await until(() => f.controller.getState().status === 'error');
  assert.equal(f.controller.workspace(), local); assert.equal(f.controller.getConnection(), undefined); assert.equal(calls, 1);
  f.fetch = () => Response.json({ errCode: 401, errMessage: 'Expired', data: null }, { status: 401 });
  await f.controller.connect(); assert.equal(f.controller.workspace().owner, 'local'); assert.equal(f.controller.getConnection(), undefined);
});
