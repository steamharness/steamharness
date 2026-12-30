import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setImmediate } from 'node:timers/promises';
import { build } from 'esbuild';

// Exercise the kernel handlers without starting Electron or touching the user's windows.
const kernel = new URL('../upstream/vscode/', import.meta.url);
const require = createRequire(new URL('package.json', kernel));
const { outputFiles } = await build({ stdin: { contents: `
  export { CodeWindow } from './src/vs/platform/windows/electron-main/windowImpl.ts';
  export { WindowMode } from './src/vs/platform/window/electron-main/window.ts';
  export { URI } from './src/vs/base/common/uri.ts';
  export { Event } from './src/vs/base/common/event.ts';
  export { WindowsMainService } from './src/vs/platform/windows/electron-main/windowsMainService.ts';
  export { NativeHostMainService } from './src/vs/platform/native/electron-main/nativeHostMainService.ts';
  export { LaunchMainService } from './src/vs/platform/launch/electron-main/launchMainService.ts';
  export { ElectronURLListener } from './src/vs/platform/url/electron-main/electronUrlListener.ts';
  export { LifecycleMainService } from './src/vs/platform/lifecycle/electron-main/lifecycleMainService.ts';
  export { AuxiliaryWindowsMainService } from './src/vs/platform/auxiliaryWindow/electron-main/auxiliaryWindowsMainService.ts';
  export { chatTitlebarDragRegions } from './src/vs/workbench/electron-browser/studioChatTitlebarDrag.ts';
  export { createStudioTray } from './src/vs/platform/windows/electron-main/studioTray.ts';
  export { WebviewMainService } from './src/vs/platform/webview/electron-main/webviewMainService.ts';`, resolveDir: fileURLToPath(kernel) },
  tsconfig: fileURLToPath(new URL('src/tsconfig.json', kernel)), bundle: true, packages: 'external', platform: 'node', format: 'cjs', write: false,
  define: { 'globalThis._VSCODE_FILE_ROOT': JSON.stringify(new URL('out/', kernel).href) } });
const loadKernel = platform => {
  const module = { exports: {} }, electron = {};
  new Function('module', 'exports', 'require', 'process', outputFiles[0].text)(module, module.exports,
    id => id === 'electron' ? electron : require(id), Object.create(process, { platform: { value: platform } }));
  return { electron, ...module.exports };
};
const hostKernel = loadKernel(process.platform);
const { electron, WindowMode, URI, Event, WindowsMainService, LaunchMainService, LifecycleMainService, chatTitlebarDragRegions, createStudioTray } = hostKernel;

test('the Windows dev protocol passes the app path unquoted to Electron', t => {
  const { electron, ElectronURLListener, Event } = loadKernel('win32');
  const calls = [];
  electron.app = Object.assign(new EventEmitter(), { setAsDefaultProtocolClient: (...args) => calls.push(args) });
  const appRoot = 'C:\\Studio Workspace\\vscode';
  const protocol = 'steamharness-studio-dev';
  const listener = new ElectronURLListener(undefined, {}, { getWindows: () => [], onDidSignalReadyWindow: Event.None },
    { appRoot, isBuilt: false, isPortable: false }, { urlProtocol: protocol }, { trace() {} });
  t.after(() => listener.dispose());

  assert.deepEqual(calls, [[protocol, process.execPath, [appRoot, '--open-url', '--']]]);
});

function createAuxiliaryService(t, platform) {
  const { electron, AuxiliaryWindowsMainService } = loadKernel(platform);
  const workArea = { x: 0, y: 0, width: 1600, height: 1024 };
  Object.assign(electron, { app: new EventEmitter(), ipcMain: { handle() {} }, screen: { getAllDisplays: () => [{ bounds: workArea, workArea }] } });
  const log = { trace() {} };
  const service = new AuxiliaryWindowsMainService({
    invokeFunction: (_fn, _state, overrides) => ({ titleBarStyle: 'default', frame: !overrides.frameless, alwaysOnTop: overrides.alwaysOnTop ?? false }),
    createInstance: (Window, ...args) => new Window(...args, { args: {} }, log, { getValue: () => undefined }, {}, { registerAuxWindow() {} }),
  }, log);
  t.after(() => service.dispose());
  return { electron, service };
}

const chatFeatures = 'popup=yes,left=100,top=100,width=780,height=680,window-native-titlebar=yes,window-studio-chat=yes';

function mockWindow(isStudioLaunchpad) {
  const win = new EventEmitter();
  const calls = [];
  return { id: isStudioLaunchpad ? 1 : 2, isStudioLaunchpad, calls,
    win: Object.assign(win, { isDestroyed: () => false, isMinimized: () => false, show: () => calls.push('show'), hide: () => calls.push('hide') }),
    showStudioLaunchpad: () => calls.push('show', 'focus'), hideStudioLaunchpad: () => win.hide(),
    sendWhenReady: (_channel, _token, action) => calls.push(action.id),
    onWillLoad: () => ({ dispose() {} }), close: () => calls.push('close') };
}

function createWindow(t, studioLaunchpad, mode = WindowMode.Normal, { electron, CodeWindow, Event, URI, LifecycleMainService } = hostKernel) {
  const calls = [], prompts = [];
  const area = { x: 0, y: 0, width: 1920, height: 1080 };
  Object.assign(electron, {
    ipcMain: new EventEmitter(), screen: { getAllDisplays: () => [{ workArea: area, bounds: area }] },
    app: { focus() {}, setProxy() {}, isHidden: () => false },
    TouchBar: class { static TouchBarSegmentedControl = class {}; },
    BrowserWindow: class extends EventEmitter {
      id = 1;
      webContents = Object.assign(new EventEmitter(), { focus() {}, session: { webRequest: { onBeforeSendHeaders() {} }, setProxy() {} } });
      constructor(options) { super(); this.options = options; this.visible = options.show; }
      isDestroyed() { return this.destroyed ?? false; }
      isVisible() { return this.visible; }
      isMinimized() { return false; }
      isMaximized() { return this.maximized ?? false; }
      isFullScreen() { return false; }
      isSimpleFullScreen() { return false; }
      isDocumentEdited() { return false; }
      getRepresentedFilename() { return ''; }
      setSheetOffset() {} setTouchBar() {} setMenuBarVisibility() {} setTitle() {}
      getNativeWindowHandle() { return Buffer.alloc(0); }
      show() { this.visible = true; calls.push('show'); }
      hide() { this.visible = false; }
      focus() { calls.push('focus'); }
      maximize() { this.maximized = true; calls.push('maximize'); }
      async loadURL(url) { calls.push(['load', url]); }
      destroy() { this.destroyed = true; this.emit('closed'); }
    },
  });
  const log = { trace() {}, error() {}, warn() {} };
  const lifecycle = new LifecycleMainService(log, { getItem() {}, close() {} }, { args: {} });
  const configuration = { getValue: () => undefined, inspect: () => ({}), onDidChangeConfiguration: Event.None };
  const dialogs = { showMessageBox: (options, owner) => {
    const response = Promise.withResolvers(); prompts.push({ options, owner, respond: response.resolve }); return response.promise;
  } };
  const window = new CodeWindow({ state: { x: 100, y: 100, width: 1000, height: 640, mode }, studioLaunchpad },
    log, { deregisterLoggers() {} }, { args: {}, isBuilt: true }, {}, {}, {}, {}, {}, configuration,
    { getWindowSplash: () => undefined }, { onDidDeleteUntitledWorkspace: Event.None }, {}, { publicLog2() {} },
    dialogs, lifecycle, { nameLong: 'SteamHarness Studio' },
    { createIPCObjectUrl: () => ({ resource: URI.parse('vscode:config'), dispose() {}, update() {} }) },
    {}, {}, { getItem: () => undefined }, { invokeFunction: () => ({ show: mode === WindowMode.Normal, tabbingIdentifier: 'Studio' }) });
  const win = window.win;
  t.after(() => { if (!win.isDestroyed()) win.destroy(); lifecycle.dispose(); });
  window.load({ userEnv: {}, isStudioLaunchpad: !!studioLaunchpad });
  const paint = (sender = win.webContents) => electron.ipcMain.emit('vscode:studioLaunchpadPainted', { sender });
  return { window, win, paint, lifecycle, calls, prompts };
}

test('foreground launchpad starts hidden and waits for its own renderer before applying native window state', t => {
  const f = createWindow(t, { background: false }, WindowMode.Maximized);
  assert.equal(f.win.options.show, false);
  assert.equal(f.win.options.paintWhenInitiallyHidden, true);
  assert.equal(f.win.options.tabbingIdentifier, undefined);
  f.window.showStudioLaunchpad();
  assert.equal(f.win.webContents.backgroundThrottling, false);
  f.win.emit('ready-to-show'); // Could be an earlier paint of the empty document.
  f.paint(new EventEmitter());
  assert.deepEqual(f.calls.slice(1), []);
  f.paint();
  assert.deepEqual(f.calls.slice(1), ['maximize', 'show', 'focus']);
  assert.equal(f.win.webContents.backgroundThrottling, true);
});

test('background launchpad stays hidden after it paints and then reveals without navigation', t => {
  const f = createWindow(t, { background: true });
  f.paint();
  assert.equal(f.win.isVisible(), false);
  f.window.showStudioLaunchpad();
  f.win.hide();
  f.window.showStudioLaunchpad();
  assert.deepEqual(f.calls.slice(1), ['show', 'focus', 'show', 'focus']);
});

test('reload of a hidden launchpad can paint again before a queued reveal', t => {
  const f = createWindow(t, { background: false });
  f.paint();
  f.window.showStudioLaunchpad();
  f.win.hide();
  f.window.load(f.window.config, { isReload: true });
  f.window.showStudioLaunchpad();
  assert.equal(f.win.isVisible(), false);
  assert.equal(f.win.webContents.backgroundThrottling, false);
  f.paint();
  assert.equal(f.win.isVisible(), true);
  assert.equal(f.win.webContents.backgroundThrottling, true);
});

test('ordinary project windows keep native startup visibility', t => {
  const f = createWindow(t, undefined);
  assert.equal(f.win.options.show, true);
  assert.equal(f.win.isVisible(), true);
});

test('chats have no native parent or global always-on-top and retain the opt-in macOS titlebar overlay', t => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    const { service } = createAuxiliaryService(t, platform);
    const overlay = { features: `${chatFeatures},window-titlebar-overlay=yes` };
    const options = service.createWindow(overlay, true);
    assert.equal(options.parent, undefined);
    assert.equal(options.alwaysOnTop, false);
    assert.equal(options.titleBarStyle, platform === 'darwin' ? 'hidden' : 'default');
    assert.equal(options.titleBarOverlay, platform === 'darwin' ? true : undefined);
    assert.equal(options.trafficLightPosition?.x, platform === 'darwin' ? 12 : undefined);
    assert.equal(service.createWindow({ features: chatFeatures }, true).titleBarStyle, 'default');
    assert.equal(service.createWindow(overlay, false).titleBarStyle, 'default');
    assert.equal(service.createWindow({ features: overlay.features.replace(',window-studio-chat=yes', '') }, true).titleBarStyle, 'default');
    assert.equal(service.createWindow({ features: overlay.features + ',window-frameless=yes' }, true).titleBarStyle, 'default');
  }
});

test('the chat titlebar drags across the full width except for buttons and selectable text', () => {
  const height = 38;
  for (const width of [390, 1120]) {
    for (const controls of [
      [{ x: 92, y: 10, width: 145, height: 19 }, { x: width - 40, y: 6, width: 30, height: 28 }],
      [{ x: 92, y: 6, width: 30, height: 28 }, { x: 130, y: 10, width: 98, height: 19 }],
      // Nested interactive elements may report overlapping rectangles.
      [{ x: 92, y: 6, width: 30, height: 28 }, { x: 112, y: 8, width: 20, height: 21 }],
      [],
    ]) {
      const regions = chatTitlebarDragRegions(width, height, controls);
      const contains = (rect, x, y) => rect.x <= x && x < rect.x + rect.width && rect.y <= y && y < rect.y + rect.height;
      let mismatch;
      for (let y = 0; y < height && !mismatch; y++) {
        for (let x = 0; x < width; x++) {
          const count = regions.filter(rect => contains(rect, x, y)).length;
          if (count !== Number(!controls.some(rect => contains(rect, x, y)))) { mismatch = { x, y, count }; break; }
        }
      }
      assert.equal(mismatch, undefined, `incorrect drag coverage: ${JSON.stringify({ width, controls, mismatch })}`);
    }
  }
});

test('the chat titlebar rejects out-of-bounds or malformed control rectangles', () => {
  const bar = { x: 0, y: 0, width: 390, height: 38 };
  assert.deepEqual(chatTitlebarDragRegions(390, 38, [bar]), []);
  for (const control of [null, { ...bar, x: -1 }, { ...bar, height: 39 }, { ...bar, width: 1.5 }]) {
    assert.equal(chatTitlebarDragRegions(390, 38, [control]), undefined);
  }
});

test('Command+W closes only the registered macOS chat window, independently of renderer focus', t => {
  for (const [platform, fromStudioLaunchpad, chat] of [['darwin', true, true], ['darwin', false, true], ['darwin', true, false], ['linux', true, true]]) {
    const { electron, service } = createAuxiliaryService(t, platform);
    let closes = 0, prevented = 0;
    const window = Object.assign(new EventEmitter(), {
      setMenu() {}, setAutoHideMenuBar() {}, setSheetOffset() {}, close() { closes++; },
    });
    electron.BrowserWindow = { fromWebContents: () => window };
    const contents = Object.assign(new EventEmitter(), { id: 5, isDestroyed: () => false });
    service.createWindow({ features: chat ? chatFeatures : chatFeatures.replace(',window-studio-chat=yes', '') }, fromStudioLaunchpad);
    service.registerWindow(contents);
    const key = (change = {}) => contents.emit('before-input-event', { preventDefault: () => prevented++ }, { type: 'keyDown', key: 'w', meta: true, ...change });
    for (const change of [{ key: 'q' }, { key: 'c' }, { meta: false, control: true }, { control: true }, { shift: true }, { alt: true }, { isComposing: true }, { type: 'keyUp' }]) key(change);
    assert.deepEqual([closes, prevented], [0, 0]);
    key(); key({ isAutoRepeat: true });
    assert.deepEqual([closes, prevented], platform === 'darwin' && fromStudioLaunchpad && chat ? [1, 2] : [0, 0]);
    window.emit('closed');
    assert.equal(contents.listenerCount('before-input-event'), 0);
    assert.equal(service.getWindowByWebContents(contents), undefined);
  }
});

test('a failed background load stays silent until requested, then retries the same launchpad', async t => {
  const f = createWindow(t, { background: true });
  f.win.webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', '', false);
  f.win.webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', '', true);
  assert.deepEqual(f.prompts, []);
  f.window.showStudioLaunchpad();
  f.window.showStudioLaunchpad();
  assert.equal(f.prompts.length, 1);
  assert.equal(f.prompts[0].owner, undefined);
  f.prompts[0].respond({ response: 0 });
  await setImmediate();
  assert.deepEqual(f.calls, [f.calls[0], f.calls[0]], 'retry reloads the same URL without showing an empty window');
  f.paint();
  assert.deepEqual(f.calls.slice(2), ['show', 'focus']);
});

test('if the bootstrap never signals, a foreground request can be dismissed without exposing an empty window', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = createWindow(t, { background: false });
  f.window.showStudioLaunchpad();
  t.mock.timers.tick(30000);
  assert.equal(f.prompts.length, 1);
  f.prompts[0].respond({ response: 1 });
  await setImmediate();
  f.paint();
  assert.equal(f.win.isVisible(), false);
  assert.equal(f.calls.length, 1);
});

test('background creation is silent and concurrent tray requests share the console', async () => {
  const window = mockWindow(true), created = Promise.withResolvers(), live = [];
  let creations = 0;
  const windows = Object.assign(Object.create(WindowsMainService.prototype), {
    lifecycleMainService: {}, getWindows: () => live,
    openInBrowserWindow: async options => {
      creations++; assert.ok(options.forceNewWindow && options.studioLaunchpad.background);
      await created.promise; live.push(window); return window;
    },
  });
  const pending = windows.openStudioLaunchpad(true);
  const reveal = windows.openStudioLaunchpad();
  assert.deepEqual(window.calls, []);
  created.resolve();
  assert.equal(await pending, window); assert.equal(await reveal, window);
  assert.equal(creations, 1); assert.deepEqual(window.calls, ['show', 'focus']);
  window.calls.length = 0;
  await windows.openStudioLaunchpad(true); assert.deepEqual(window.calls, []);
  await windows.openStudioLaunchpad(); assert.deepEqual(window.calls, ['show', 'focus', 'studio.internalShowLaunchpad']);
  assert.deepEqual(windows.resolveContextWindow.call({ getWindowById: () => window }, { contextWindowId: 1 }, false), { windowToUse: undefined, forceNewWindow: true });
});

test('only a single explicit Launchpad request can opt out of window reuse', async () => {
  const { NativeHostMainService } = loadKernel(process.platform);
  const requests = [];
  const host = Object.assign(Object.create(NativeHostMainService.prototype), {
    environmentMainService: { args: {} },
    windowsMainService: { getWindowById: id => ({ isStudioLaunchpad: id === 1 }), open: async config => { requests.push(config); } },
  });
  const target = { folderUri: URI.file('/projects/demo') };
  const options = { forceNewWindow: true, studioNewProjectWindow: true };
  await host.openWindow(1, [target], options);
  await host.openWindow(2, [target], options);
  await host.openWindow(1, [target, target], options);
  await host.openWindow(1, [target], { ...options, forceReuseWindow: true });
  await host.openWindow(1, [target], { forceNewWindow: true });
  assert.deepEqual(requests.map(config => config.studioNewProjectWindow), [true, false, false, false, false]);
});

for (const kind of ['folder', 'workspace']) {
  test(`only an explicit new project window bypasses ${kind} reuse and gets its own backup`, async () => {
    const folder = kind === 'folder';
    const uri = URI.file(folder ? '/projects/demo' : '/projects/demo.code-workspace');
    const workspace = { id: 'demo', [folder ? 'uri' : 'configPath']: uri };
    const existing = { openedWorkspace: workspace }, created = {}, backups = [];
    const windows = Object.assign(Object.create(WindowsMainService.prototype), {
      logService: { trace() {} }, configurationService: { getValue: () => undefined },
      getWindows: () => [existing], getWindowById: () => ({ isStudioLaunchpad: true }),
      folderLocationsMainService: { getFolderLocation: () => undefined },
      doOpenFilesInExistingWindow: (_config, window) => window,
      backupMainService: { registerEmptyWindowBackup: ({ backupFolder }) => { backups.push(backupFolder); return backupFolder; } },
      userDataProfilesMainService: { getProfileForWorkspace: () => undefined, setProfileForWorkspace: async () => {} },
      openInBrowserWindow: async options => {
        assert.equal(options.forceNewWindow, true);
        assert.equal(options.studioOpenedFromLibrary, true);
        assert.equal(options.workspace, workspace);
        assert.deepEqual(options.studioProjectEntry, folder ? { uri: uri.toString() } : undefined);
        await windows.doOpenInBrowserWindow({ load() {} }, { workspace, profiles: {} }, options, {});
        return created;
      },
    });
    const open = studioNewProjectWindow => windows.doOpen({ forceNewWindow: true, contextWindowId: 7, studioNewProjectWindow,
      studioProjectEntry: folder ? { uri: uri.toString() } : undefined }, folder ? [] : [{ workspace }], folder ? [{ workspace }] : [], [], false, undefined, [], []);
    assert.equal((await open(false)).windows[0], existing);
    assert.equal((await open(true)).windows[0], created);
    assert.equal(backups.length, 1);
    assert.ok(backups[0] && backups[0] !== workspace.id);
    assert.equal((await open(false)).windows[0], existing);
  });
}

test('tray previews pass only bounded display metadata and open the center in the correct account', async () => {
  const { WindowsMainService, electron } = loadKernel('linux');
  const sent = [], snapshots = [], badges = [];
  electron.app = { setBadgeCount: count => badges.push(count) };
  const launchpad = Object.assign(mockWindow(true), { isReady: true, send: (...args) => sent.push(args) });
  const project = mockWindow(false);
  const windows = Object.assign(Object.create(WindowsMainService.prototype), {
    getWindows: () => [project, launchpad], getWindowById: id => id === launchpad.id ? launchpad : project,
    studioTray: { setNotifications: value => snapshots.push(value) },
  });
  const data = { count: 4, canMarkRead: true, items: [
    { id: 'chat-1', icon: 'chat', title: 'Team', chatCount: 3, time: 125000, target: { id: 'private' }, uri: 'private' },
    { id: 'card', title: 'Card', icon: 'success', avatar: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEgAAABIAQAAAAB9lo7qAAAAD0lEQVR4nGNgGAWjYPgAAALQAAFbrPJzAAAAAElFTkSuQmCC' },
    ...['file:///private.png', 'https://example.invalid/pic', 'data:image/svg+xml,<svg/>', 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEgAAABI', 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEgAAABI'+'A'.repeat(33000)]
      .map((avatar, index) => ({ id: 'image-'+index, title: 'Unsafe', icon: 'chat', avatar })),
    { id: 'bad', icon: 'url(https://example.invalid)', title: 'A'.repeat(550), time: Infinity, chatCount: 5 },
  ] };
  windows.setStudioTrayNotifications(project.id, data, 'untrusted');
  assert.equal(snapshots.length, 0);
  windows.setStudioTrayNotifications(launchpad.id, data, 'account-a');
  assert.deepEqual(badges, [4]);
  const [chat, card, ...others] = snapshots[0].items;
  assert.equal(card.avatar, data.items[1].avatar);
  assert.ok(others.every(item => item.avatar === undefined));
  const invalid = others.at(-1);
  assert.deepEqual(JSON.parse(JSON.stringify(chat)), { id: 'chat-1', title: 'Team', icon: 'chat', time: 125000, chatCount: 3 });
  assert.equal(invalid.title.length, 500);
  assert.equal(invalid.icon, 'system');
  assert.equal(invalid.time, undefined);
  assert.equal(invalid.chatCount, undefined);
  const first = windows.runStudioTrayNotificationAction('openCenter');
  assert.deepEqual(sent[0].slice(2), ['account-a', 'openCenter']);
  windows.setStudioTrayNotifications(launchpad.id, data, 'account-b');
  assert.equal(await first, false);
  assert.deepEqual(launchpad.calls, []);
  const second = windows.runStudioTrayNotificationAction('openCenter');
  windows.finishStudioTrayNotificationAction(launchpad.id, sent[1][1], true);
  assert.equal(await second, true);
  assert.deepEqual(launchpad.calls, ['show', 'focus']);
  assert.deepEqual(project.calls, []);
  const direct = windows.runStudioTrayNotificationAction({ open: 'local-example' });
  windows.finishStudioTrayNotificationAction(launchpad.id, sent[2][1], 'external');
  assert.equal(await direct, true);
  assert.deepEqual(launchpad.calls, ['show', 'focus'], 'an IDE handoff must not refocus the Launchpad');
});

test('tray clear-read is scoped to the resident Launchpad, and cancels on account change', async () => {
  const { WindowsMainService } = loadKernel('linux');
  const sent = [], warnings = [];
  const launchpad = Object.assign(mockWindow(true), { isReady: true, send: (...args) => sent.push(args) });
  const project = Object.assign(mockWindow(false), { isReady: true, send: () => assert.fail('A project window cannot handle tray notifications') });
  const windows = Object.assign(Object.create(WindowsMainService.prototype), {
    getWindows: () => [project, launchpad], getWindowById: id => id === launchpad.id ? launchpad : project,
    dialogMainService: { showMessageBox: async options => warnings.push(options.type) },
  });
  const snapshot = { count: 0, items: [] };
  windows.setStudioTrayNotifications(launchpad.id, snapshot, 'account-a');
  const result = windows.clearReadStudioTrayNotifications();
  const [channel, id, scope, action] = sent[0];
  assert.deepEqual([channel, scope, action], ['vscode:studioTrayNotificationAction', 'account-a', 'clearRead']);
  windows.finishStudioTrayNotificationAction(project.id, id, false);
  await windows.clearReadStudioTrayNotifications();
  assert.equal(sent.length, 1, 'a duplicate click and a reply from a different window cannot complete the action');
  windows.finishStudioTrayNotificationAction(launchpad.id, id, true);
  await result;
  assert.deepEqual(warnings, []);

  const canceled = windows.clearReadStudioTrayNotifications();
  const oldId = sent[1][1];
  windows.setStudioTrayNotifications(launchpad.id, snapshot, 'account-b');
  await canceled;
  assert.deepEqual(warnings, []);
  const newAction = windows.clearReadStudioTrayNotifications();
  windows.finishStudioTrayNotificationAction(launchpad.id, oldId, true);
  windows.finishStudioTrayNotificationAction(launchpad.id, sent[2][1], false);
  await newAction;
  assert.deepEqual(warnings, ['warning'], 'only a failure in the current account is reported');
});

test('second launch without paths reveals the console and an explicit path takes normal project routing', async () => {
  const calls = [];
  const launch = Object.assign(Object.create(LaunchMainService.prototype), { windowsMainService: {
    hasStudioLaunchpad: true, openStudioLaunchpad: () => { calls.push('console'); return mockWindow(true); },
    open: options => { calls.push([...options.cli._]); return [mockWindow(false)]; },
  } });
  await launch.startOpenWindow({ _: [] }, {});
  await launch.startOpenWindow({ _: ['/example/project'] }, {});
  assert.deepEqual(calls, ['console', ['/example/project']]);
});

test('an inbox request shows only the launchpad and dispatches when ready, even on cold creation', async () => {
  const project = mockWindow(false), resident = mockWindow(true), live = [project];
  const windows = Object.assign(Object.create(WindowsMainService.prototype), {
    lifecycleMainService: {}, getWindows: () => live,
    openInBrowserWindow: async () => { live.push(resident); return resident; },
  });
  for (let i = 0; i < 2; ++i) {
    await windows.openStudioLaunchpad(false, 'inbox');
    assert.deepEqual(resident.calls.splice(0), ['show', 'focus', 'studio.internalOpenLaunchpadInbox']);
    assert.deepEqual(project.calls, []);
  }
});

test('close hides only the console without closing the conversation; explicit quit unloads the console', async () => {
  const lifecycle = Object.assign(Object.create(LifecycleMainService.prototype), {
    trace() {}, windowCounter: 0, windowToCloseRequest: new Set(), _onBeforeCloseWindow: { fire() {} }, unload: async () => false,
  });
  const consoleWindow = mockWindow(true), project = mockWindow(false);
  const conversation = mockWindow(false);
  lifecycle.registerAuxWindow(conversation);
  conversation.win.on('close', () => conversation.calls.push('close'));
  for (const window of [consoleWindow, project]) lifecycle.registerWindow(window);
  const close = window => window.win.emit('close', { preventDefault() {} });
  close(consoleWindow); close(project); await setImmediate();
  assert.deepEqual(consoleWindow.calls, ['hide']); assert.deepEqual(project.calls, ['close']);
  assert.deepEqual(conversation.calls, []);
  lifecycle._quitRequested = true; close(consoleWindow); await setImmediate();
  assert.deepEqual(consoleWindow.calls, ['hide', 'close']);
});

function fullscreenLaunchpad(t, platform = 'darwin') {
  const { win, window, paint, lifecycle } = createWindow(t, { background: false }, WindowMode.Normal, loadKernel(platform));
  paint();
  window.showStudioLaunchpad();
  const actions = [];
  win.fullscreen = true;
  win.isFullScreen = () => win.fullscreen;
  win.setFullScreen = value => actions.push(['fullscreen', value]);
  win.hide = () => { actions.push('hide'); win.visible = false; };
  lifecycle.registerWindow(window);
  const close = () => {
    let prevented = false;
    win.emit('close', { preventDefault() { prevented = true; } });
    assert.ok(prevented);
  };
  const leave = () => { win.fullscreen = false; win.emit('leave-full-screen'); };
  return { win, window, lifecycle, actions, close, leave };
}

test('closing the macOS Launchpad releases its fullscreen or Split View space before hiding', t => {
  const f = fullscreenLaunchpad(t);
  f.close();
  f.close();
  assert.deepEqual(f.actions, [['fullscreen', false]]);
  assert.ok(f.win.isVisible());
  f.leave();
  assert.deepEqual(f.actions, [['fullscreen', false], 'hide']);
  assert.equal(f.win.isVisible(), false);
  f.window.showStudioLaunchpad();
  assert.ok(f.win.isVisible());
  f.close();
  assert.equal(f.win.isVisible(), false, 'windowed close still hides immediately');
});

test('a new Launchpad reveal cancels a pending hide during macOS fullscreen exit', t => {
  const f = fullscreenLaunchpad(t);
  f.close();
  f.window.showStudioLaunchpad();
  f.leave();
  assert.deepEqual(f.actions, [['fullscreen', false]]);
  assert.ok(f.win.isVisible());
});

test('closing during a macOS fullscreen transition waits for the native exit event', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const entering of [true, false]) {
    const f = fullscreenLaunchpad(t);
    f.win.fullscreen = !entering;
    f.window.toggleFullScreen();
    f.win.fullscreen = false; // macOS can report windowed throughout the animation.
    f.close();
    assert.deepEqual(f.actions, [['fullscreen', entering]]);
    if (entering) {
      f.win.fullscreen = true;
      f.win.emit('enter-full-screen');
      assert.deepEqual(f.actions, [['fullscreen', true], ['fullscreen', false]]);
    }
    f.leave();
    assert.equal(f.actions.at(-1), 'hide');
  }
});

test('a missing macOS exit event can never hide a still-fullscreen Launchpad or block a retry', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fullscreenLaunchpad(t);
  f.close();
  t.mock.timers.tick(10000);
  assert.ok(f.win.isVisible());
  f.close();
  f.win.fullscreen = false;
  t.mock.timers.tick(10000);
  assert.deepEqual(f.actions, [['fullscreen', false], ['fullscreen', false], 'hide']);
});

test('quitting or destroying the Launchpad cancels a pending fullscreen hide', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const quitting of [true, false]) {
    const f = fullscreenLaunchpad(t);
    f.close();
    if (quitting) f.lifecycle._quitRequested = true;
    else f.win.destroy();
    f.leave();
    t.mock.timers.tick(10000);
    assert.deepEqual(f.actions, [['fullscreen', false]]);
  }
});

test('simple macOS fullscreen and non-macOS windows still hide immediately', t => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    const f = fullscreenLaunchpad(t, platform);
    if (platform === 'darwin') f.win.isSimpleFullScreen = () => true;
    f.close();
    assert.deepEqual(f.actions, ['hide']);
  }
});

test('the branded tray icon preserves launchpad and quit actions', async () => {
  const calls = []; let statusIcon, items;
  const isMacintosh = process.platform === 'darwin';
  const asset = isMacintosh ? 'templatePng' : 'colorPng';
  const expected = await readFile(new URL('../upstream/vscode/src/vs/platform/windows/electron-main/studioTray.ts', import.meta.url), 'utf8');
  const expectedBytes = Buffer.from(new RegExp(`const ${asset} = '([^']+)'`).exec(expected)[1], 'base64');
  let templateImage = false;
  const image = { setTemplateImage(value) { templateImage = value; } };
  Object.assign(electron, { Menu: { buildFromTemplate: template => (items = template) },
    nativeImage: { createFromBuffer: (bytes, options) => {
      assert.ok(bytes.equals(expectedBytes), `the tray uses the embedded SteamHarness Studio ${asset} artwork`);
      assert.equal(options.scaleFactor, 2);
      if (isMacintosh) {
        const dimensions = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)]; // PNG IHDR width and height
        assert.deepEqual(dimensions, [36, 36], 'the macOS template keeps its 18-point canvas at 2x');
      }
      return image;
    } },
    Tray: class extends EventEmitter {
      constructor(icon) { super(); assert.equal(icon, image); statusIcon = this; }
      setToolTip() {} setContextMenu() {} popUpContextMenu() {} destroy() { calls.push('destroy'); }
    } });
  const tray = createStudioTray(() => calls.push('show'), () => calls.push('quit'), async () => true, () => calls.push('clear'), assert.fail);
  assert.equal(templateImage, isMacintosh);
  statusIcon.emit('click'); items[0].click(); items.at(-1).click(); tray.dispose();
  assert.deepEqual(calls, ['show', 'show', 'quit', 'destroy']);
});

test('macOS webviews preserve native Hide, Hide Others, Minimize and nested-iframe Full Screen shortcuts', async t => {
  const { WebviewMainService } = loadKernel('darwin');
  const createFrame = (url, parent = null) => ({ url, parent });
  const workbench = createFrame('vscode-file://vscode-app/workbench.html');
  const webview = createFrame('vscode-webview://studio-webview/index.html', workbench);
  const content = createFrame('vscode-webview://studio-webview/fake.html', webview);
  const nested = createFrame('http://127.0.0.1:4173/store', content);
  let focusedFrame = nested;
  const ignoreCalls = [];
  const contents = Object.assign(new EventEmitter(), {
    id: 42,
    isDestroyed: () => false,
    setIgnoreMenuShortcuts: value => ignoreCalls.push(value),
  });
  Object.defineProperty(contents, 'focusedFrame', { get: () => focusedFrame });
  const service = new WebviewMainService(
    { createInstance: () => ({ dispose() {} }) },
    { getWindowById: id => id === 1 ? { win: { isDestroyed: () => false, webContents: contents } } : undefined },
    { trace() {}, error() {}, warn() {} },
  );
  t.after(() => service.dispose());
  await service.setIgnoreMenuShortcuts({ windowId: 1 }, true);
  const press = (key, code, modifiers = {}) => {
    contents.emit('before-input-event', {}, { type: 'keyDown', key, code, meta: true, control: false, alt: false, shift: false, ...modifiers });
    return ignoreCalls.at(-1);
  };

  assert.deepEqual([
    press('h', 'KeyH'), // Cmd+H Hide in nested iframe
    press('h', 'KeyH', { alt: true }), // Cmd+Option+H Hide Others in nested iframe
    press('m', 'KeyM'), // Cmd+M Minimize in nested iframe
    press('f', 'KeyF', { control: true }), // Cmd+Ctrl+F Full Screen in nested iframe (e.g. Store/IM)
    press('f', 'KeyF', { shift: true }), // Cmd+Shift+F stays ignored
    press('f', 'KeyF', { alt: true }), // Cmd+Option+F stays ignored
    press('q', 'KeyA'), // Cmd+Q on AZERTY stays ignored
  ], [false, false, false, false, true, true, true]);

  focusedFrame = content;
  assert.deepEqual([
    press('h', 'KeyH'), // Cmd+H Hide in direct webview
    press('h', 'KeyH', { alt: true }), // Cmd+Option+H Hide Others in direct webview
    press('m', 'KeyM'), // Cmd+M Minimize in direct webview
    press('f', 'KeyF', { control: true }), // Direct webview forwards Cmd+Ctrl+F to workbench
  ], [false, false, false, true]);
});
