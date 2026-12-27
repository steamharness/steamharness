import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Script } from 'node:vm';
import { inflateSync } from 'node:zlib';
import { transform } from 'esbuild';
import { JSDOM } from 'jsdom';
import { fixture, snapshot, source } from './helpers/studio-tray-fixture.mjs';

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

test('macOS composes a tintable count next to the unmodified mark and clears it at zero', async () => {
  const { tray, icons, tooltips, original } = fixture('mac', 'zh-cn');
  const code = await readFile(new URL('electron-main/studioTray.ts', source), 'utf8');
  const rgba = decodeAlpha(Buffer.from(/const templatePng = '([^']+)'/.exec(code)[1], 'base64'));
  original.toBitmap = () => Buffer.from(rgba);
  for (const count of [1, 8, 12, 102, 103, 0]) tray.setNotifications(snapshot(count));
  assert.deepEqual(icons.map(image => image.options?.width), [68, 68, 76, 88, undefined]);
  assert.equal(icons.at(-1), original);
  assert.notDeepEqual(icons[0].pixels, icons[1].pixels);
  for (const { pixels, options, isTemplate } of icons.slice(0, -1)) {
    assert.ok(isTemplate);
    assert.equal(options.height, 36);
    assert.equal(options.scaleFactor, 2);
    assert.ok(pixels.every((value, i) => i % 4 === 3 || value === 0), 'template uses alpha ink only');
    for (let y = 0; y < 36; y++) {
      const start = y * options.width * 4;
      assert.ok(pixels.subarray(start, start + 144).equals(rgba.subarray(y * 144, (y + 1) * 144)));
    }
    const middle = pixels.subarray((18 * options.width + 41) * 4, (19 * options.width - 5) * 4);
    const alpha = middle.filter((_, i) => i % 4 === 3);
    assert.ok(alpha.includes(0) && alpha.includes(255), 'numerals are cut out of the badge');
  }
  assert.deepEqual(tooltips.slice(-3), ['SteamHarness Studio · 102 条未读消息', 'SteamHarness Studio · 103 条未读消息', 'SteamHarness Studio']);
});

test('macOS falls back to a native digit label if its bitmap dimensions are unavailable', () => {
  const { tray, icon, original, titles } = fixture('mac', 'en');
  const bitmap = original.toBitmap;
  original.toBitmap = () => Buffer.alloc(0);
  for (const unread of [12, 102, 103]) tray.setNotifications(snapshot(unread));
  original.toBitmap = bitmap;
  tray.setNotifications(snapshot(1));
  assert.deepEqual(titles, ['12', '99+', '']);
  assert.equal(icon.titleOptions.fontType, 'monospacedDigit');
});

for (const platform of ['win', 'linux']) {
  test(`${platform} tray paints an unread count at physical icon resolution and restores its original image`, () => {
    const { tray, icons, titles, original } = fixture(platform, 'en');
    for (const unread of [12, 102, 103, 0]) tray.setNotifications(snapshot(unread));
    assert.equal(icons.length, 3);
    assert.equal(titles.length, 0);
    assert.equal(icons[2], original);
    assert.equal(JSON.stringify(icons[1].options), JSON.stringify({ width: 32, height: 32, scaleFactor: 2 }));
    for (const { pixels } of icons.slice(0, 2)) {
      assert.ok(pixels.subarray(0, 32 * 14 * 4).every(channel => channel === 0), 'the mark above the badge is untouched');
      const alpha = pixels.filter((_, i) => i % 4 === 3);
      assert.ok(alpha.includes(255));
      assert.ok(alpha.some(value => value > 0 && value < 255), 'the capsule has an antialiased edge');
      assert.equal(alpha.at(-1), 0, 'a square corner must not cover the original icon');
      assert.ok(pixels.some((value, i) => i % 4 === 0 && value > 80 && value < 240 && pixels[i+3] === 255), 'smoothed digit strokes');
    }
    assert.notDeepEqual(icons[0].pixels, icons[1].pixels, '12 and 99+ have different visible labels');
  });
}

test('left click opens the Launchpad at zero, otherwise opens an anchored preview without opening the Launchpad', async () => {
  const { tray, icon, panels, actions } = fixture('mac', 'zh-cn');
  const bounds = { x: -19, y: 0, width: 18, height: 25 };
  icon.emit('click', {}, bounds);
  assert.deepEqual(actions, ['launchpad']);
  assert.equal(panels.length, 0);
  const message = { id: 'local-bot', icon: 'library', title: 'Bot', detail: '实际消息预览' };
  tray.setNotifications(snapshot(3, message));
  icon.emit('click', {}, bounds);
  await setImmediate();
  const [panel] = panels;
  assert.deepEqual(JSON.parse(JSON.stringify(panel.bounds)), { x: -374, y: 31, width: 368, height: 170 });
  assert.equal(panel.options.type, 'panel');
  assert.equal(panel.options.vibrancy, 'popover');
  assert.equal(panel.options.visualEffectState, 'active');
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
  assert.equal(panel.options.transparent, true);
  assert.equal(panel.options.hasShadow, false);
  assert.equal(panel.state.platform, 'win');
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
    const { tray, icon, panels } = fixture('win', 'en');
    tray.setNotifications(snapshot(1, { id: 'local-example', icon: 'download', title: 'Bot', detail: message }));
    icon.emit('click', {});
    await setImmediate();
    const { state } = panels[0];
    events.emit('vscode:studioTray:preview', {}, state);
    assert.equal(document.querySelector('li .detail').textContent, message);
    assert.equal(document.querySelectorAll('img').length, 0);
    const button = document.querySelector('button');
    button.click(); button.click();
    assert.deepEqual(requests, [['vscode:studioTray:readAll']]);
    assert.equal(button.disabled, true);
    assert.equal(button.textContent, 'Marking…');
    result.resolve(false); await setImmediate();
    assert.equal(button.disabled, false);
    assert.equal(button.textContent, 'Mark all as read');
    assert.equal(document.querySelector('[role=alert]').textContent, state.labels.failed);
    document.querySelector('li button').click();
    await setImmediate();
    assert.deepEqual(requests[1], ['vscode:studioTray:open', 'local-example']);
    assert.equal(document.querySelector('[role=alert]').textContent, state.labels.openFailed);
  } finally { dom.window.close(); }
});


test('small counts form a circle and every two-digit tray label is distinct', () => {
  const { tray, icons } = fixture('win', 'en');
  for (let n = 1; n <= 101; n++) tray.setNotifications(snapshot(n));
  assert.equal(icons.length, 100, '100 and 101 share the 99+ image');
  assert.equal(new Set(icons.map(icon => icon.pixels.toString('base64'))).size, 100);
  const circle = icons[0].pixels;
  for (let y = 14; y < 32; y++) {
    assert.ok(circle.subarray(y * 128, y * 128 + 14 * 4).every(channel => channel === 0));
  }
  const alpha = (x, y) => circle[(y * 32 + x) * 4 + 3];
  assert.equal(alpha(14, 14), 0);
  assert.equal(alpha(31, 14), 0);
  assert.ok(alpha(14, 23) > 240 && alpha(14, 23) < 255);
  assert.equal(alpha(14, 23), alpha(22, 14), 'both axes get the same edge smoothing');
  assert.equal(alpha(15, 23), 255);
});

test('the center shortcut is scoped to the live preview and navigates without acknowledging an item', async () => {
  const { tray, icon, panels, actions } = fixture('win', 'zh-cn');
  tray.setNotifications({ count: 2, items: [{ id: 'chat', title: 'Team', icon: 'chat' }], canMarkRead: false });
  icon.emit('click', {});
  await setImmediate();
  const [panel] = panels;
  assert.equal(panel.state.labels.center, '打开通知中心');
  const event = { senderFrame: panel.webContents.mainFrame };
  assert.equal(await panel.center({ senderFrame: { ...event.senderFrame } }), false);
  assert.equal(await panel.open(event), false);
  assert.deepEqual(actions, []);
  assert.equal(await panel.center(event), true);
  assert.deepEqual(actions, ['center']);
  assert.ok(panel.isDestroyed());
  assert.equal(await panel.center(event), false);
});

test('the preview fits each monitor and caps the list at five rows as unread counts change', async () => {
  for (const platform of ['mac', 'win']) {
    for (const area of [{ x: -1440, y: 25, width: 1440, height: 875 }, { x: 200, y: -600, width: 320, height: 325 }]) {
      for (const x of [area.x - 20, area.x + area.width]) for (const y of [area.y - 22, area.y + area.height]) {
        const { tray, icon, panels } = fixture(platform, 'en', undefined, area);
        const messages = Array.from({ length: 12 }, (_, i) => ({ id: String(i), icon: 'store', title: 'Item ' + i }));
        tray.setNotifications(snapshot(1, messages[0]));
        icon.emit('click', {}, { x, y, width: 20, height: 22 });
        await setImmediate();
        const [panel] = panels;
        const single = panel.bounds.height;
        tray.setNotifications(snapshot(5, ...messages.slice(0, 5)));
        const full = panel.bounds;
        assert.ok(full.height > single);
        assert.ok(full.x >= area.x && full.y >= area.y);
        assert.ok(full.x + full.width <= area.x + area.width && full.y + full.height <= area.y + area.height);
        tray.setNotifications(snapshot(12, ...messages));
        assert.deepEqual(panel.bounds, full);
        assert.equal(panel.state.items.length, 12);
        tray.setNotifications(snapshot(1, messages[1]));
        assert.equal(panel.bounds.height, single);
        tray.dispose();
      }
    }
  }
});
