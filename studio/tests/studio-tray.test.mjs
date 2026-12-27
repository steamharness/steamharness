import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext, Script } from 'node:vm';
import { inflateSync } from 'node:zlib';
import { build, transform } from 'esbuild';
import { JSDOM } from 'jsdom';

const source = new URL('../upstream/vscode/src/vs/platform/windows/', import.meta.url);
const { text: code } = (await build({ entryPoints: [fileURLToPath(new URL('electron-main/studioTray.ts', source))], write: false, bundle: true,
  format: 'cjs', platform: 'node', external: ['electron'], plugins: [{ name: 'mock-host', setup(builder) {
    builder.onResolve({ filter: /\/(platform|network|nls|lifecycle)\.js$/ }, ({ path }) => ({ path, external: true }));
  } }],
})).outputFiles[0];
const snapshot = (count, ...items) => ({ count, canMarkRead: count > 0, items });

function fixture(platform, language, markAll = async () => true) {
  const icons = [], titles = [], tooltips = [];
  const panels = [], actions = [], errors = [];
  const workArea = { x: -1440, y: 25, width: 1440, height: 875 };
  const original = {
    getSize: () => ({ width: 16, height: 16 }),
    toBitmap: () => Buffer.alloc(32 * 32 * 4),
    setTemplateImage() {},
  };
  let icon;
  class Tray extends EventEmitter {
    destroyed = false;
    constructor() { super(); icon = this; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
    setImage(image) { icons.push(image); }
    setTitle(title) { titles.push(title); }
    setToolTip(tip) { tooltips.push(tip); }
    setContextMenu(menu) { this.menu = menu; }
    popUpContextMenu(menu) { this.menu = menu; }
  }
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {},
        setWindowOpenHandler: () => {},
        send: (_channel, data) => { this.state = data; },
        ipc: { handle: (channel, handler) => { if(channel.endsWith(':open')) this.open = handler; else this.mark = handler; } },
      });
      panels.push(this);
    }
    loadURL(url) {
      // The installed workbench rejects all file:// navigations on the default session.
      if (!url.startsWith('vscode-file://vscode-app/')) return Promise.reject(new Error('Blocked local file navigation'));
      this.webContents.mainFrame.url = new URL(url).href;
      return Promise.resolve();
    }
    setBounds(bounds) { this.bounds = bounds; }
    isVisible() { return !!this.visible && !this.destroyed; }
    isDestroyed() { return !!this.destroyed; }
    show() { this.visible = true; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  const modules = {
    electron: { Tray, BrowserWindow, screen: { getCursorScreenPoint: () => ({ x: -20, y: 900 }), getDisplayNearestPoint: () => ({ workArea }) },
      nativeImage: { createFromBuffer: () => original, createFromBitmap: (pixels, options) => ({ pixels, options }) }, Menu: { buildFromTemplate: items => items } },
    'platform.js': { isLinux: platform === 'linux', isMacintosh: platform === 'mac' },
    'nls.js': { getNLSLanguage: () => language },
    'network.js': { FileAccess: {
      asFileUri: file => ({ fsPath: path.join(path.parse(process.cwd()).root, 'Studio Dev', file) }),
      asBrowserUri: file => new URL(file, 'vscode-file://vscode-app/Studio%20Dev/'),
    } },
    'lifecycle.js': { toDisposable: dispose => ({ dispose }) },
  };
  const module = { exports: {} };
  runInNewContext(code, { module, Buffer, require: filename => modules[path.basename(filename)] });
  const tray = module.exports.createStudioTray(() => actions.push('launchpad'), () => actions.push('quit'), markAll,
    async id => { actions.push(['open', id]); return true; }, () => actions.push('clear-read'), error => { errors.push(error); });
  return { tray, icon, panels, actions, icons, titles, tooltips, original, errors };
}

test('the tray uses the embedded 2x Vortex Core artwork for both platform families', async () => {
  const source = await readFile(new URL('../upstream/vscode/src/vs/platform/windows/electron-main/studioTray.ts', import.meta.url), 'utf8');
  for (const [name, size] of [['templatePng', 36], ['colorPng', 32]]) {
    const bytes = Buffer.from(new RegExp(`const ${name} = '([^']+)'`).exec(source)[1], 'base64');
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [size, size]);
    assert.ok(bytes.includes(Buffer.from('IEND')), 'embedded tray image is a complete PNG');
  }
});

// Alpha mask of Vortex Core (24), rendered independently from the selected
// six-blade design. It guards the actual silhouette, not just PNG validity.
const vortexSilhouette = 'eNpjYBjyQNHMRZcdnwLV2if/geDPTj/capgYOEt+glT9n8EoLIBNBVd4qjQDQzhYzf8ohkYtTCVxb////+LPwHAYYhCD9SNZdCXVYKkfugz1YEYTg9z/w4yoSoL+QexYxpAPpk0YHP7/T0JRwvsKouT/S4YpIGoOA8Oi//+voxhU/x8GOF+AlLAypIM4lkhKGB88aYspALn2i8qFh6schZzWgDXkIqkx2s0PohK//9/LYGDAMBFmaCeSGh8hBlYLTy2GjL9uS/7/X+wJU1OApEaEIRLk6Kt+2gYgKf1GiJJf6shu1v4NEW2AqNH1uwzyYyiDKJKaEpjpnov//1/k9S+dQdPNjIVB2AdJTS9MzQQGfX2Gg/+/J4JEBfcZIKkpACtYaS/gsv7JFdVvQPbRovjOZ/eQ3WMFFP2XzMAGDNz/z3ngAVqNrIbxxv//CxgYFoAkJjK8gSp5zo0SYcn//9symINlchiWQ5T89UGNd8Yj/2UYmsFSNQx6P0D0vzL09CP7yIphFljNQQYG/y///7+KwEyHWo0MMRA7whgYpBJCOLClZwFhxhlgNT9LuRiYcecMn21/QKoe1ariy2PsWg7GckO/LGEAAOMtSqY=';
function decodeAlpha(bytes) {
  const chunks = []; let offset = 8;
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset), type = bytes.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT') chunks.push(bytes.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
  }
  const data = inflateSync(Buffer.concat(chunks));
  const pixels = Buffer.alloc(36 * 36 * 4), bpp = 4, stride = 36 * bpp;
  for (let y = 0; y < 36; y++) {
    const filter = data[y * (stride + 1)], row = y * stride, prior = row - stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? pixels[row + x - bpp] : 0, b = y ? pixels[prior + x] : 0;
      const c = y && x >= bpp ? pixels[prior + x - bpp] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const predictor = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      const filters = [0, a, b, (a + b) >> 1, predictor];
      pixels[row + x] = (data[y * (stride + 1) + x + 1] + filters[filter]) & 255;
    }
  }
  return pixels;
}

test('the macOS menu bar template matches the six-blade Vortex Core silhouette and uses only alpha ink', async () => {
  const source = await readFile(new URL('../upstream/vscode/src/vs/platform/windows/electron-main/studioTray.ts', import.meta.url), 'utf8');
  const bytes = Buffer.from(/const templatePng = '([^']+)'/.exec(source)[1], 'base64');
  const rgba = decodeAlpha(bytes), expected = inflateSync(Buffer.from(vortexSilhouette, 'base64'));
  const alpha = Buffer.alloc(36 * 36);
  for (let i = 0; i < alpha.length; i++) {
    assert.deepEqual([...rgba.subarray(i * 4, i * 4 + 3)], [0, 0, 0], 'macOS recolors the template using alpha alone');
    alpha[i] = rgba[i * 4 + 3];
  }
  assert.equal(alpha.compare(expected), 0, 'menu bar artwork is the selected Vortex Core, with six curved blades and a solid hub');
});

test('the macOS menu bar shows a localized tooltip and clears its title at zero unread', () => {
  const { tray, icons, titles, tooltips } = fixture('mac', 'zh-cn');
  for (const unread of [12, 102, 103, 0]) tray.setNotifications(snapshot(unread));
  assert.deepEqual(titles, [' 12', ' 99+', '']);
  assert.equal(icons.length, 0);
  assert.deepEqual(tooltips.slice(2), ['SteamHarness Studio · 102 条未读消息', 'SteamHarness Studio · 103 条未读消息', 'SteamHarness Studio']);
});

for (const platform of ['win', 'linux']) {
  test(`${platform} tray paints an unread count at physical icon resolution and restores its original image`, () => {
    const { tray, icons, titles, original } = fixture(platform, 'en');
    for (const unread of [12, 102, 103, 0]) tray.setNotifications(snapshot(unread));
    assert.equal(icons.length, 3);
    assert.equal(titles.length, 0);
    assert.equal(icons[2], original);
    assert.equal(JSON.stringify(icons[1].options), JSON.stringify({ width: 32, height: 32, scaleFactor: 2 }));
    assert.deepEqual([...icons[1].pixels.subarray(0, 32 * 18 * 4)], new Array(32 * 18 * 4).fill(0), 'the brand mark above the badge is untouched');
    assert.ok(icons[1].pixels.includes(0xff), 'the badge occupies actual bitmap pixels');
    assert.notDeepEqual(icons[0].pixels, icons[1].pixels, '12 and 99+ have different visible labels');
  });
}

test('left click opens the Launchpad at zero, otherwise opens an anchored preview without opening the Launchpad', async () => {
  const { tray, icon, panels, actions } = fixture('mac', 'zh-cn');
  const bounds = { x: -19, y: 0, width: 18, height: 25 };
  icon.emit('click', {}, bounds);
  assert.deepEqual(actions, ['launchpad']);
  assert.equal(panels.length, 0);
  const message = { title: 'Bot', detail: '实际消息预览' };
  tray.setNotifications(snapshot(3, message));
  icon.emit('click', {}, bounds);
  await setImmediate();
  const [panel] = panels;
  assert.deepEqual(JSON.parse(JSON.stringify(panel.bounds)), { x: -366, y: 31, width: 360, height: 122 });
  assert.equal(panel.options.webPreferences.sandbox, true);
  assert.equal(panel.options.webPreferences.nodeIntegration, false);
  assert.equal(panel.webContents.mainFrame.url, 'vscode-file://vscode-app/Studio%20Dev/vs/platform/windows/electron-browser/studioTrayPreview.html');
  assert.ok(path.isAbsolute(panel.options.webPreferences.preload));
  assert.equal(panel.options.webPreferences.contextIsolation, true);
  assert.deepEqual(panel.state.items, [message]);
  assert.equal(panel.state.labels.readAll, '全部已读');
  assert.deepEqual(actions, ['launchpad']);
  tray.setNotifications(snapshot(3, { title: 'Another sender' }));
  assert.equal(panel.state.items[0].title, 'Another sender', 'same count does not mean the preview is unchanged');
  tray.setNotifications(snapshot(3, { title: 'New account' }), true);
  assert.equal(panel.isDestroyed(), true);
});

test('tray opens only a current preview from its own frame and leaves chat-only counts alone', async () => {
  const { tray, icon, panels, actions } = fixture('mac', 'zh-cn');
  tray.setNotifications({count: 3, canMarkRead: false, items: [{ id: 'chat-3', title: 'Room' }]});
  icon.emit('click', {});
  await setImmediate();
  const [panel] = panels;
  const event = { senderFrame: panel.webContents.mainFrame };
  assert.equal(await panel.mark(event), false);
  assert.equal(await panel.open({ senderFrame: { ...event.senderFrame } }, 'chat-3'), false);
  assert.equal(await panel.open(event, 'gone'), false);
  assert.deepEqual(actions, []);
  assert.equal(await panel.open(event, 'chat-3'), true);
  assert.deepEqual(actions, [['open', 'chat-3']]);
  assert.equal(panel.isDestroyed(), true);
});

test('mark all waits for acknowledgement and keeps failed notifications retryable', async () => {
  let succeed = false, attempts = 0;
  const { tray, icon, panels, actions } = fixture('win', 'en', async () => {
    attempts++;
    if (succeed) tray.setNotifications(snapshot(0));
    return succeed;
  });
  tray.setNotifications(snapshot(1, { title: 'Unread message' }));
  icon.emit('click', {}); // Missing tray bounds use the cursor.
  await setImmediate();
  const [panel] = panels;
  assert.ok(panel.bounds.y + panel.bounds.height < 900, 'bottom tray opens above the taskbar');
  assert.equal(await panel.mark({ senderFrame: { url: panel.webContents.mainFrame.url } }), false);
  assert.equal(attempts, 0, 'a foreign frame cannot mark notifications read');
  const event = { senderFrame: panel.webContents.mainFrame };
  assert.equal(await panel.mark(event), false);
  assert.equal(panel.state.count, 1);
  assert.equal(panel.isVisible(), true);
  succeed = true;
  assert.equal(await panel.mark(event), true);
  assert.equal(panel.isDestroyed(), true);
  icon.emit('click', {});
  assert.deepEqual(actions, ['launchpad']);
  assert.equal(attempts, 2);
});

test('right click dismisses the preview and clear-read does not mark unread notifications', async () => {
  const { tray, icon, panels, actions } = fixture('mac', 'en');
  tray.setNotifications(snapshot(1));
  icon.emit('click', {});
  await setImmediate();
  icon.emit('right-click');
  assert.equal(panels[0].isDestroyed(), true);
  assert.deepEqual(Array.from(icon.menu, ({ label, type }) => label ?? type), ['Show Launchpad', 'Clear Read Notifications', 'separator', 'Quit SteamHarness Studio']);
  icon.menu[1].click(); icon.menu[0].click(); icon.menu[3].click();
  assert.deepEqual(actions, ['clear-read', 'launchpad', 'quit']);
  icon.emit('click', {}); await setImmediate();
  assert.equal(panels[1].state.count, 1);
});

test('the Chinese clear-read menu item is present even with no unread notifications', () => {
  const { icon, actions } = fixture('mac', 'zh-cn');
  icon.emit('right-click');
  const action = icon.menu.find(item => item.label === '清空已读消息');
  action.click();
  assert.deepEqual(actions, ['clear-read']);
  assert.equal(fixture('linux', 'en').icon.menu[1].label, 'Clear Read Notifications');
});

test('a broken preload closes the empty preview and opens the Launchpad without clearing unread', async () => {
  const { tray, icon, panels, actions, errors } = fixture('mac', 'en');
  tray.setNotifications(snapshot(1, { title: 'Unread message' }));
  icon.emit('click', {});
  const [panel] = panels;
  const error = new Error('Could not load preload');
  panel.webContents.emit('preload-error', {}, '/preview.js', error);
  await setImmediate();
  assert.deepEqual({ visible: panel.isVisible(), destroyed: panel.isDestroyed(), actions, errors },
    { visible: false, destroyed: true, actions: ['launchpad'], errors: [error] });
  icon.emit('click', {});
  await setImmediate();
  assert.equal(panels[1].state.count, 1);
});

test('a failure sending the initial preview also opens the Launchpad', async () => {
  const { tray, icon, panels, actions, errors } = fixture('mac', 'en');
  tray.setNotifications(snapshot(1));
  icon.emit('click', {});
  const [panel] = panels;
  const error = new Error('Could not send the preview');
  panel.webContents.send = () => { throw error; };
  await setImmediate();
  assert.deepEqual({ destroyed: panel.isDestroyed(), actions, errors },
    { destroyed: true, actions: ['launchpad'], errors: [error] });
});

test('a failed acknowledgement does not leave an empty popup after an independent read', async () => {
  const result = Promise.withResolvers();
  const { tray, icon, panels, actions } = fixture('mac', 'en', () => result.promise);
  tray.setNotifications(snapshot(1));
  icon.emit('click', {});
  await setImmediate();
  const [panel] = panels;
  const marked = panel.mark({ senderFrame: panel.webContents.mainFrame });
  tray.setNotifications(snapshot(0));
  result.resolve(false);
  assert.equal(await marked, false);
  assert.equal(panel.isDestroyed(), true);
  icon.emit('click', {});
  assert.deepEqual(actions, ['launchpad']);
});

test('the sandboxed preview renders literal text and provides a localized retry state', async () => {
  const directory = new URL('electron-browser/', source);
  const html = await readFile(new URL('studioTrayPreview.html', directory), 'utf8');
  const { code: preload } = await transform(await readFile(new URL('preload-studioTrayPreview.ts', directory), 'utf8'), { loader: 'ts', format: 'esm' });
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  try {
    const result = Promise.withResolvers();
    const events = new EventEmitter(), { document } = dom.window;
    const requests = [];
    dom.window.require = () => ({ ipcRenderer: { on: (name, listener) => events.on(name, listener), invoke: (...args) => { requests.push(args); return result.promise; } } });
    new Script(preload).runInContext(dom.getInternalVMContext());
    if (document.readyState === 'loading') await new Promise(resolve => dom.window.addEventListener('DOMContentLoaded', resolve, { once: true }));
    else document.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
    const message = '<img src=x onerror=alert(1)>';
    events.emit('vscode:studioTray:preview', {}, { ...snapshot(1, { id: 'local-example', title: 'Bot', detail: message }), language: 'en',
      labels: { title: 'Unread notifications', readAll: 'Mark all as read', reading: 'Marking…', failed: 'Try again', openFailed: 'No longer available', noPreview: 'No preview available.' } });
    assert.equal(document.querySelector('li span').textContent, message);
    assert.equal(document.querySelectorAll('img').length, 0);
    const button = document.querySelector('button');
    button.click(); button.click();
    assert.deepEqual(requests, [['vscode:studioTray:readAll']]);
    assert.equal(button.disabled, true);
    assert.equal(button.textContent, 'Marking…');
    result.resolve(false); await setImmediate();
    assert.equal(button.disabled, false);
    assert.equal(button.textContent, 'Mark all as read');
    assert.equal(document.querySelector('[role=alert]').textContent, 'Try again');
    document.querySelector('li button').click();
    await setImmediate();
    assert.deepEqual(requests[1], ['vscode:studioTray:open', 'local-example']);
    assert.equal(document.querySelector('[role=alert]').textContent, 'No longer available');
  } finally { dom.window.close(); }
});
