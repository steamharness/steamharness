import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as next } from 'node:timers/promises';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import { JSDOM } from 'jsdom';
import { register } from 'tsx/esm/api';
register();

const { RemoteProjectWindow } = await import('../extensions/studio-workstation/src/remote-project-window.ts');
const { remoteProjectFrame } = await import('../extensions/studio-workstation/src/remote-project-frame.ts');
const { requestRemotePreview } = await import('../extensions/studio-workstation/src/remote-project-api.mts');
const { studioRemoteProject } = await import('../upstream/vscode/src/vs/platform/window/common/studioRemoteProject.ts');
const id = '12345678-abcd-1234-abcd-123456789012';
const owner = 'e'.repeat(64);
const target = { owner, name: 'A Bot', type: 'bot', id };
const projectUri = 'steamharness-remote:/' + id;
const chrome = { active: true, projectUri, height: 52, left: 240, right: 42, revision: 3 };
const connection = { serverUrl: 'http://127.0.0.1:7126', accessToken: 'account-secret' };
const origin = 'http://' + id + '-1234567890123456.projects.localhost:7126';
const preview = origin + '/_connect?ticket=one-use';
const ok = (url = preview) => Response.json({ errCode: 0, data: { name: target.name, url } });

test('window arguments retain the remote identity only and reject invalid owners or projects', () => {
  assert.deepEqual(studioRemoteProject({ ...target, ...connection, preview, cwd: '/home', projectUri }), target);
  for (const invalid of [null, {}, { owner: 'local' }, { id: 'invalid' }, { name: '  ' }, { type: 'folder' }, { name: 'a'.repeat(121) }]) {
    assert.equal(studioRemoteProject(invalid && Object.keys(invalid).length ? { ...target, ...invalid } : invalid), undefined);
  }
});

test('native Steam windows are reused by owner and project, including concurrent opens and failed starts', async () => {
  const text = await readFile(new URL('../upstream/vscode/src/vs/platform/windows/electron-main/windowsMainService.ts', import.meta.url), 'utf8');
  const file = ts.createSourceFile('windows.ts', text, ts.ScriptTarget.Latest, true);
  const service = file.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === 'WindowsMainService');
  const members = service.members.filter(member => ['openingRemoteProjects', 'openRemoteProject', 'openEmptyWindow'].includes(member.name?.text));
  const body = ts.transpile('class Windows {' + members.map(node => node.getText(file)).join('\n') + '}', { target: ts.ScriptTarget.ES2022 });
  const host = new Function('studioRemoteProject', body + ';return new Windows();')(studioRemoteProject);
  const windows = [];
  host.getWindows = () => windows;
  let opens = 0, fail = true;
  host.openInBrowserWindow = async options => {
    opens++; await next();
    assert.equal(options.forceNewWindow, true);
    assert.equal(options.workspace, undefined);
    assert.deepEqual(options.cli._, []);
    if (fail) { fail = false; throw new Error('Launch failed'); }
    const win = { config: options, win: { isDestroyed: () => !!win.closed }, focus() { win.focused = true; } };
    windows.push(win); return win;
  };
  const open = (identity = target) => host.openEmptyWindow({}, { studioRemoteProject: identity });
  assert.deepEqual(await open({ ...target, owner: 'local' }), []);
  await assert.rejects(open(), /Launch failed/);
  const [[first], [second]] = await Promise.all([open(), open()]);
  assert.equal(first, second); assert.equal(opens, 2);
  assert.equal((await open())[0], first);
  assert.equal(first.focused, true);
  assert.notEqual((await open({ ...target, owner: 'f'.repeat(64) }))[0], first);
  first.closed = true;
  assert.notEqual((await open())[0], first);
});

test('remote preview must be issued for the requested project and local development port', async t => {
  for (const url of [origin + '/path?ticket=1', origin + '/_connect', preview.replace(id, 'other'),
    preview.replace(':7126', ':7127'), preview.replace('.localhost', '.example'), preview.replace('http://', 'http://user@')]) {
    const mock = t.mock.method(globalThis, 'fetch', async () => ok(url));
    await assert.rejects(requestRemotePreview(connection, id, 'bad preview'), /bad preview/);
    mock.mock.restore();
  }
});

function fixture(t) {
  let accountListener, themeListener;
  const f = { owner, current: connection, theme: 'light', panels: [], sent: [], calls: [], changes: 0 };
  const vscode = {
    env: { language: 'zh-cn' }, ViewColumn: { One: 1 },
    commands: { async executeCommand(name, ...args) {
      f.calls.push([name, ...args]);
      if (name === 'studio.internalGetWindowChrome') return chrome;
    } },
    window: {
      onDidChangeActiveColorTheme(listener) { themeListener = listener; return { dispose() {} }; },
      createWebviewPanel(kind, title, column, options) {
        assert.equal(kind, 'studio.project'); assert.equal(column, 1); assert.equal(title, target.name);
        assert.deepEqual(options.localResourceRoots, []);
        let close;
        const panel = {
          visible: true, active: true, reveals: 0,
          webview: { html: '', onDidReceiveMessage(callback) { panel.receive = callback; }, postMessage(message) { f.sent.push(message); } },
          onDidChangeViewState() {}, onDidDispose(callback) { close = callback; },
          dispose() { panel.closed = true; close(); }, reveal() { panel.reveals++; },
        };
        f.panels.push(panel); return panel;
      },
    },
  };
  f.account = { getConnection: () => f.current, connect: async () => f.current, workspace: () => ({ owner: f.owner }),
    onDidChange(listener) { accountListener = listener; return { dispose() {} }; }, waitForWorkspaceAccount() {}, open() { f.accountOpened = true; } };
  f.accountChanged = () => accountListener();
  f.changeTheme = value => { f.theme = value; themeListener(); };
  f.view = new RemoteProjectWindow(vscode, f.account, { ...target, projectUri }, () => f.theme, () => chrome, () => f.changes++);
  t.after(() => f.view.dispose());
  return f;
}

test('remote Steam waits for the project handshake, reuses the panel and closes on account changes', async t => {
  const f = fixture(t);
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, connection.serverUrl + '/api/remote-projects/' + id + '/open');
    assert.equal(init.headers.Authorization, 'Bearer ' + connection.accessToken);
    return ok();
  });
  const ready = f.view.prepare();
  assert.equal(f.view.prepare(), ready);
  await next();
  const [panel] = f.panels;
  assert.equal(f.view.ready, false);
  assert.ok(panel.webview.html.includes('projectLocale=zh-CN'));
  assert.ok(!panel.webview.html.includes(connection.accessToken));
  panel.receive({ type: 'workflow-frame-ready' });
  assert.ok(await ready);
  f.changeTheme('dark');
  assert.equal(f.sent.at(-1).theme, 'dark');
  assert.equal(f.sent.at(-1).windowChrome.projectUri, undefined);
  panel.receive({ type: 'workflow-window-menu', version: 1, menuWidth: 260 });
  assert.deepEqual(f.calls.at(-1), ['studio.internalProjectMenuWidth', projectUri, 260]);
  assert.ok(await f.view.prepare());
  assert.equal(fetch.mock.callCount(), 1); assert.equal(panel.reveals, 1);
  f.current = undefined; f.accountChanged();
  assert.equal(panel.closed, true); assert.equal(f.view.ready, false); assert.ok(f.view.issue.action);
  panel.receive({ type: 'workflow-frame-ready' }); assert.equal(f.view.ready, false);
  f.current = connection; f.owner = 'f'.repeat(64); f.view.retry();
  assert.equal(await f.view.prepare(), false);
  assert.equal(fetch.mock.callCount(), 1);
});

test('offline retry obtains a new ticket and closing during startup ignores a late response', async t => {
  const f = fixture(t);
  let complete;
  const response = new Promise(resolve => { complete = resolve; });
  const fetch = t.mock.method(globalThis, 'fetch', () => response);
  fetch.mock.mockImplementationOnce(async () => Response.json({ errCode: 503 }, { status: 503 }));
  assert.equal(await f.view.prepare(), false);
  assert.match(f.view.issue.message, /offline/);
  f.view.retry();
  const pending = f.view.prepare();
  await next(); assert.equal(fetch.mock.callCount(), 2);
  f.view.dispose(); complete(ok());
  assert.equal(await pending, false);
  assert.equal(f.panels.length, 0);
});

test('switching session while the frame is loading cancels work and retries with the replacement account session', async t => {
  const f = fixture(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => ok());
  const pending = f.view.prepare(); await next();
  f.current = { ...connection, accessToken: 'new-token' }; f.accountChanged();
  assert.equal(await pending, false);
  assert.equal(f.panels[0].closed, true);
  f.view.retry();
  const second = f.view.prepare(); await next();
  f.panels[0].receive({ type: 'workflow-frame-ready' });
  assert.equal(f.view.ready, false);
  f.panels[1].receive({ type: 'workflow-frame-ready' });
  assert.equal(await second, true);
  assert.equal(fetch.mock.calls[1].arguments[1].headers.Authorization, 'Bearer new-token');
});

test('sandbox bridges native display geometry only and ignores forged or oversized drag regions', () => {
  const calls = [];
  const html = remoteProjectFrame(new URL(preview), '"><script>invalid()</script>', 'en', 'light', chrome, 'a'.repeat(32));
  const dom = new JSDOM(html, { url: 'https://example.test/wrapper', runScripts: 'dangerously',
    beforeParse(window) { window.acquireVsCodeApi = () => ({ postMessage: message => calls.push(JSON.parse(JSON.stringify(message))) }); } });
  try {
    const { window } = dom;
    const frame = window.document.querySelector('iframe');
    assert.equal(frame.title, '"><script>invalid()</script>');
    assert.ok(!frame.getAttribute('sandbox').includes('allow-top-navigation'));
    assert.equal(new URL(frame.src).searchParams.get('projectLocale'), 'en');
    assert.doesNotMatch(html, /visibility:\s*hidden/);
    const outgoing = [];
    frame.contentWindow.postMessage = (data, to) => outgoing.push({ data, to });
    const message = (data, source = frame.contentWindow, from = origin) => window.dispatchEvent(new window.MessageEvent('message', { source, origin: from, data }));
    frame.dispatchEvent(new window.Event('load'));
    assert.equal(outgoing[0].to, origin);
    assert.equal(outgoing[0].data.windowChrome.projectUri, undefined);
    assert.deepEqual(Object.keys(outgoing[0].data).sort(), ['theme', 'type', 'windowChrome']);
    const layout = { type: 'workflow-window-drag', version: 1, width: 800, height: 480, regions: [{ x: 310, y: 0, width: 55, height: 24 }], menuWidth: 264 };
    message(layout, frame.contentWindow, 'https://other.invalid');
    message(layout, window); message({ ...layout, regions: Array(129).fill(layout.regions[0]) });
    message({ ...layout, regions: [{ ...layout.regions[0], y: 300 }] });
    message({ type: 'workflow-path-picker', version: 1 }); message({ type: 'workflow-resolve-local-files', version: 1 });
    assert.equal(calls.length, 0);
    message(layout);
    assert.deepEqual(calls.map(c => c.type), ['studio-window-drag-regions', 'workflow-window-menu', 'workflow-frame-ready']);
    assert.equal(frame.inert, false);
    message({ type: 'workflow-host', theme: 'dark', windowChrome: { ...chrome, revision: 1, left: 100 } }, window, window.origin);
    assert.equal(outgoing.at(-1).data.theme, 'dark'); assert.equal(outgoing.at(-1).data.windowChrome.left, chrome.left);
  } finally { dom.window.close(); }
});
