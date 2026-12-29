// Isolated headless geometry proof using the native switcher and actual CLI header styles.
import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { build } from 'esbuild';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const proof = process.env.STEAMHARNESS_UI_PROOF ?? path.join(root, 'studio/.studio/steam-chrome');
await mkdir(proof, { recursive: true });
const nativeCss = await readFile(path.join(root, 'studio/upstream/vscode/src/vs/workbench/browser/parts/media/studioMode.css'), 'utf8');
const source = await readFile(path.join(root, 'studio/upstream/vscode/src/vs/workbench/browser/parts/studioMode.ts'), 'utf8');
const nativeCode = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, experimentalDecorators: true } }).outputText;
const webCode = await build({ absWorkingDir: root, stdin: { contents: "export { ProjectWindowChrome } from './cli/src/web/ui/window-chrome'; export { iconHtml } from './cli/src/web/ui/ui'", resolveDir: root, loader: 'ts' }, bundle: true, platform: 'browser', format: 'iife', globalName: 'WebChrome', outfile: 'chrome.js', write: false });
const webJs = webCode.outputFiles.find(file => file.path.endsWith('.js'))?.text ?? webCode.outputFiles[0].text;
const iconRoot = path.join(root, 'cli/node_modules/@vscode/codicons/dist');
const icons = (await readFile(path.join(iconRoot, 'codicon.css'), 'utf8')).replace(/url\([^)]*codicon\.ttf[^)]*\)/g, `url(data:font/ttf;base64,${(await readFile(path.join(iconRoot, 'codicon.ttf'))).toString('base64')})`);
const baseCss = await readFile(path.join(root, 'cli/src/web/ui/style.css'), 'utf8');
const chromeCss = await readFile(path.join(root, 'cli/src/web/ui/window-chrome.css'), 'utf8');
const kanbanCss = await readFile(path.join(root, 'cli/src/web/ui/kanban-style.css'), 'utf8');
const glyph = name => `<span class="codicon codicon-${name}" aria-hidden="true"></span>`;
const avatar = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="4" fill="#2363e9"/><path d="m16 6 9 5v10l-9 5-9-5V11Zm0 0v20m-9-15 9 5 9-5M7 21l9-5 9 5" fill="none" stroke="white" stroke-width="1.4"/></svg>').toString('base64')}`;
const browser = await chromium.launch({ channel: process.env.STEAMHARNESS_UI_BROWSER ?? 'chrome', headless: true });
const results = [];
try {
  for (const [release, zoom, width] of [[true, 1, 1200], [true, 1.5, 2048], [true, .8, 1000], [false, 1.5, 1400]]) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, deviceScaleFactor: 1 });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.setContent(`<style>
      html,body{margin:0;height:100%;font:13px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
      .monaco-workbench{--vscode-fontSize-body1:13px;--vscode-fontSize-label1:12px;--vscode-codiconFontSize:16px;--vscode-codiconFontSize-compact:12px;--vscode-spacing-size20:2px;--vscode-spacing-size40:4px;--vscode-spacing-size60:6px;--vscode-spacing-size80:8px;--vscode-spacing-size120:12px;--vscode-spacing-size160:16px;--vscode-spacing-size200:20px;--vscode-spacing-size240:24px;--vscode-spacing-size280:28px;--vscode-spacing-size320:32px;--vscode-spacing-size400:40px;--vscode-strokeThickness:1px;--vscode-cornerRadius-small:4px;--vscode-cornerRadius-medium:6px;--vscode-foreground:#333;--vscode-editor-background:white;--zoom-factor:${zoom};position:relative;zoom:${zoom};width:${width / zoom}px;height:${800 / zoom}px}
      iframe{display:block;width:100%;height:100%;border:0} #left,#right{display:none}
      ${icons}\n${nativeCss}
      </style><div class="monaco-workbench mac studio-steam-mode"><div id="left"></div><div id="right"></div><iframe></iframe></div>`);
    const frame = page.frames()[1];
    await frame.setContent(`<style>${icons}\n${baseCss}\n${chromeCss}</style><div id="app"><header class="toolbar"><div class="project-title"><button id="menu" class="icon-button">${glyph('layout-sidebar-left')}</button><h1>Agent</h1></div><div class="toolbar-actions"><button class="icon-button">${glyph('layout')}</button><button class="icon-button">${glyph('add')}</button><button id="bot" class="icon-button"></button></div></header><main></main></div>`);
    await frame.addScriptTag({ content: webJs });
    await frame.evaluate(() => {
      document.querySelector('#bot').innerHTML = WebChrome.iconHtml('steamharness-bot');
      window.chromeFixture = new WebChrome.ProjectWindowChrome();
    });
    const remoteLabel = zoom === 1 ? '远程执行' : 'Runs remotely';
    await page.evaluate(({ nativeCode, release, avatar, remoteLabel }) => {
      const event = () => ({ dispose() {} });
      class Emitter { listeners = new Set(); event = listener => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; }; fire(value) { for (const fn of this.listeners) fn(value); } }
      class Disposable { items = []; _register(item) { this.items.push(item); return item; } dispose() { for (const item of this.items.reverse()) item.dispose(); } }
      class DisposableStore extends Disposable { add(item) { return this._register(item); } clear() { this.dispose(); this.items = []; } }
      const $ = (selector, attributes, ...children) => { const [tag, ...classes] = selector.split('.'); const node = document.createElement(tag || 'div'); node.className = classes.join(' '); for (const [key, value] of Object.entries(attributes ?? {})) { if (key === 'hidden') node.hidden = value; else node.setAttribute(key, value); } node.append(...children); return node; };
      const registered = new Map();
      const common = { $, icon: name => $(`span.codicon.codicon-${name}`, { 'aria-hidden': 'true' }), studioBotIcon: 'steamharness-bot',
        append: (parent, child) => parent.appendChild(child), getWindow: () => window, Emitter, Disposable, DisposableStore,
        addDisposableListener: (target, name, fn) => { target.addEventListener(name, fn); return { dispose: () => target.removeEventListener(name, fn) }; },
        toDisposable: dispose => ({ dispose }), onDidChangeFullscreen: event, onDidChangeZoomLevel: event, CommandsRegistry: { registerCommand: (id, fn) => { registered.set(id, fn); return { dispose() { registered.delete(id); } }; } }, getDefaultHoverDelegate: () => ({}), Parts: { AUXILIARYBAR_PART: 'tools' }, studioLocaleStrings: { loadingProject: 'Loading project...', showTools: 'Show Tools', hideTools: 'Hide Tools' }, StudioStartInput: class {} };
      window.runNativeCommand = (id, ...args) => registered.get(id)?.({}, ...args);
      const module = { exports: {} }, require = () => new Proxy(common, { get: (values, key) => key in values ? values[key] : () => {} });
      new Function('module', 'exports', 'require', nativeCode)(module, module.exports, require);
      const native = module.exports, visibility = new Emitter(); let visible = false;
      common.studioLocaleStrings.remoteExecution = remoteLabel;
      window.showRemote = () => {
        native.initializeStudioReleaseProject({ projectUri: 'steamharness-remote:/test', name: 'A long project title '.repeat(8), avatarUrl: avatar }, false, undefined, true);
      };
      const layout = { mainContainer: document.querySelector('.monaco-workbench'), isVisible: () => visible, getContainer: () => undefined,
        onDidChangePartVisibility: visibility.event, onDidChangePanelPosition: event, onDidChangePanelAlignment: event, onDidLayoutMainContainer: event };
      const commands = { executeCommand: async (command, value) => { if (command === 'studio.internalUpdateWindowChrome') document.querySelector('iframe').contentWindow.chromeFixture.update(value); else if (command === 'workbench.action.toggleAuxiliaryBar') { visible = !visible; visibility.fire(); } } };
      if (release) native.initializeStudioReleaseProject({ projectUri: 'file:///release', name: '三角洲', avatarUrl: avatar });
      else {
        native.studioWindowChrome.projectUri = 'file:///dev';
        native.studioModeState.state = { available: true, projectUri: 'file:///dev', project: { name: '资源部长', avatarUrl: avatar }, labels: {} };
      }
      window.switcher = new native.StudioModeSwitcher(document.querySelector('#left'), document.querySelector('#right'), commands, { error: error => { throw error; } }, layout, { setupManagedHover: () => ({ update() {}, dispose() {} }) });
      if (!release) native.studioModeState.setMode(true, false);
    }, { nativeCode, release, avatar, remoteLabel });
    await frame.locator('#app[data-studio-window-chrome]').waitFor();
    assert.equal(await page.locator('.studio-project-search').count(), 0, 'Files & Commands search bar must not be rendered');
    assert.equal(await page.locator('.studio-steam-tools-chrome .studio-project-account').count(), 0, 'Top-right Steam tools bar must not render account');
    if (!release) {
      await frame.evaluate(() => {
        const app = document.querySelector('#app');
        const menu = document.createElement('aside');
        menu.id = 'project-menu';
        menu.className = 'project-menu';
        menu.innerHTML = '<div class="menu-heading"><span>对话列表</span></div><div id="chats"><div id="session-list"><button class="session active">新对话</button><button class="session">你读取一下当前电脑可以连接 ssh 的设备</button></div></div>';
        app.prepend(menu);
        app.classList.add('menu-open');
      });
      await page.evaluate(avatar => {
        const host = document.createElement('div');
        host.className = 'studio-project-account';
        host.innerHTML = `<div class="monaco-action-bar"><ul class="actions-container"><li class="action-item studio-profile-item"><a class="action-label codicon codicon-account has-avatar" role="button"><img class="accounts-avatar" src="${avatar}" alt=""><span class="studio-profile-name">gaoruicheng</span></a></li></ul></div>`;
        window.switcher.accountDock.append(host);
        window.runNativeCommand('studio.internalProjectMenuWidth', 'file:///dev', 264);
      }, avatar);
      await page.waitForFunction(() => !document.querySelector('.studio-steam-account-chrome').hidden);
      const steamRail = await page.evaluate(() => {
        const dock = document.querySelector('.studio-steam-window-chrome').getBoundingClientRect();
        const account = document.querySelector('.studio-steam-account-chrome').getBoundingClientRect();
        const label = document.querySelector('.studio-steam-account-chrome .action-label').getBoundingClientRect();
        const avatarBox = document.querySelector('.studio-steam-account-chrome .accounts-avatar').getBoundingClientRect();
        const name = document.querySelector('.studio-steam-account-chrome .studio-profile-name');
        return { dockHeight: dock.height, accountWidth: account.width, accountHeight: account.height, labelHeight: label.height, avatarWidth: avatarBox.width, nameText: name.textContent, nameVisible: getComputedStyle(name).display !== 'none' };
      });
      const footerReserved = await frame.evaluate(() => document.querySelector('#project-menu > .studio-window-footer-slot')?.getBoundingClientRect().height ?? 0);
      assert.ok(Math.abs(steamRail.dockHeight - 108 * zoom) < 2, JSON.stringify(steamRail));
      assert.ok(Math.abs(steamRail.accountHeight - 52 * zoom) < 2, JSON.stringify(steamRail));
      assert.ok(Math.abs(steamRail.accountWidth - 263 * zoom) < 2, JSON.stringify(steamRail));
      assert.ok(Math.abs(steamRail.avatarWidth - 26 * zoom) < 2, JSON.stringify(steamRail));
      assert.ok(Math.abs(footerReserved - 52) < 2, JSON.stringify({ footerReserved }));
      assert.equal(steamRail.nameVisible, true);
      assert.equal(steamRail.nameText, 'gaoruicheng');
      const themeColors = await page.evaluate(() => {
        const wb = document.querySelector('.monaco-workbench');
        const read = () => ({
          dock: getComputedStyle(document.querySelector('.studio-steam-window-chrome')).backgroundColor,
          account: getComputedStyle(document.querySelector('.studio-steam-account-chrome')).backgroundColor,
        });
        wb.classList.add('vs');
        const light = read();
        wb.classList.replace('vs', 'vs-dark');
        const dark = read();
        wb.classList.remove('vs-dark');
        return { light, dark };
      });
      assert.deepEqual(themeColors, {
        light: { dock: 'rgb(248, 248, 248)', account: 'rgb(248, 248, 248)' },
        dark: { dock: 'rgb(23, 24, 25)', account: 'rgb(23, 24, 25)' },
      });
      await page.screenshot({ path: path.join(proof, 'steam-bottom-account.png') });
      await frame.evaluate(() => {
        document.querySelector('#app').classList.remove('menu-open');
        document.querySelector('#project-menu')?.remove();
      });
      await page.evaluate(() => window.runNativeCommand('studio.internalProjectMenuWidth', 'file:///dev', 0));
      await page.waitForFunction(() => document.querySelector('.studio-steam-account-chrome').hidden === true);
      assert.equal(await frame.locator('.studio-window-footer-slot').count(), 0);
    }
    if (release) {
      assert.equal(await page.locator('.studio-mode-toggle').isVisible(), false, 'The first release shell must not show an IDE switch before inspection');
      assert.equal(await page.locator('.studio-release-project-name').textContent(), '三角洲');
      assert.equal(await page.locator('.studio-steam-toggle-tools').getAttribute('aria-expanded'), 'false');
    }
    await page.evaluate(() => document.fonts.ready); await frame.evaluate(() => document.fonts.ready);
    const geometry = async () => {
      const outer = await page.evaluate(() => { const box = selector => { const r = document.querySelector(selector).getBoundingClientRect(); return { y: r.y, height: r.height, center: r.y + r.height / 2 }; }; return { project: box('.studio-mode-switcher'), tool: box('.studio-steam-toggle-tools'), nativeIcon: getComputedStyle(document.querySelector('.studio-steam-toggle-tools .codicon')).fontSize, logo: document.querySelector('.studio-release-project-logo').getBoundingClientRect().height }; });
      const inner = await frame.evaluate(() => { const r = document.querySelector('#menu').getBoundingClientRect(); return { center: r.y + r.height / 2, icon: getComputedStyle(document.querySelector('#menu .codicon')).fontSize }; });
      const frameBox = await page.locator('iframe').boundingBox();
      return { ...outer, entryCenter: frameBox.y + inner.center * zoom, webIcon: inner.icon };
    };
    const value = await geometry(); results.push({ release, zoom, width, ...value });
    assert.ok(Math.abs(value.project.center - value.entryCenter) < 1, JSON.stringify(value));
    assert.ok(Math.abs(value.tool.center - value.entryCenter) < 1, JSON.stringify(value));
    assert.equal(value.webIcon, '16px');
    assert.equal(value.nativeIcon, value.webIcon);
    if (release) assert.ok(Math.abs(value.logo - 20 * zoom) < 1, JSON.stringify(value));
    if (release && zoom === 1) {
      // Long release titles must truncate cleanly inside the dock and never cross the sidebar border or overlap the toolbar heading.
      await page.evaluate(uri => {
        const longName = 'Supervisor 科研助手与路线图';
        window.runNativeCommand('studio.internalUpdateModeState', {
          kind: 'project', releaseOnly: true, available: true, ready: true, projectUri: uri,
          project: { name: longName, avatarUrl: document.querySelector('.studio-release-project-logo').getAttribute('src') },
          labels: {},
        });
      }, 'file:///release');
      await frame.evaluate(() => {
        const app = document.querySelector('#app');
        const menu = document.createElement('aside');
        menu.id = 'project-menu';
        menu.className = 'project-menu';
        menu.innerHTML = '<div class="menu-heading"><span>对话列表</span></div>';
        app.prepend(menu);
        app.classList.add('menu-open');
        document.querySelector('.project-title h1').textContent = '你好';
      });
      const checkClipped = async (expectedDockMax) => {
        const bounds = await page.evaluate(() => {
          const box = selector => { const r = document.querySelector(selector).getBoundingClientRect(); return { x: r.x, right: r.right, width: r.width }; };
          const name = document.querySelector('.studio-release-project-name');
          return { dock: box('.studio-steam-window-chrome'), caption: box('.studio-release-caption'), label: box('.studio-release-project-name'),
            overflowing: name.scrollWidth > name.clientWidth };
        });
        const innerHeading = await frame.evaluate(() => {
          const h1 = document.querySelector('.project-title h1').getBoundingClientRect();
          const menu = document.querySelector('#project-menu').getBoundingClientRect();
          return { headingLeft: h1.left, menuRight: menu.right };
        });
        assert.ok(bounds.dock.width <= expectedDockMax + 1, JSON.stringify(bounds));
        assert.ok(bounds.caption.right <= bounds.dock.right + 0.5, JSON.stringify(bounds));
        assert.ok(bounds.label.right <= bounds.dock.right + 0.5, JSON.stringify(bounds));
        assert.ok(bounds.label.right < innerHeading.menuRight, JSON.stringify({ bounds, innerHeading }));
        assert.ok(bounds.label.right < innerHeading.headingLeft, JSON.stringify({ bounds, innerHeading }));
        assert.equal(bounds.overflowing, true, JSON.stringify(bounds));
      };
      // Legacy CLI (no menuWidth reported): stays inside 244px compact dock and sidebar border.
      await checkClipped(244);
      // Updated CLI reporting 264px sidebar width: expands cleanly to 263px and still truncates inside the sidebar border.
      await page.evaluate(() => window.runNativeCommand('studio.internalProjectMenuWidth', 'file:///release', 264));
      await page.waitForFunction(() => Math.round(document.querySelector('.studio-steam-window-chrome').getBoundingClientRect().width) === 263);
      await checkClipped(263);
      await page.screenshot({ path: path.join(proof, 'release-long-title.png') });
      await frame.evaluate(() => {
        document.querySelector('#app').classList.remove('menu-open');
        document.querySelector('#project-menu')?.remove();
        document.querySelector('.project-title h1').textContent = 'Agent';
      });
      await page.evaluate(() => window.runNativeCommand('studio.internalProjectMenuWidth', 'file:///release', 0));
      await page.waitForFunction(() => Math.round(document.querySelector('.studio-steam-window-chrome').getBoundingClientRect().width) === 244);
      const collapsedBounds = await page.evaluate(() => ({
        dockRight: document.querySelector('.studio-steam-window-chrome').getBoundingClientRect().right,
        labelRight: document.querySelector('.studio-release-project-name').getBoundingClientRect().right,
      }));
      const collapsedMenuLeft = await frame.evaluate(() => document.querySelector('#menu').getBoundingClientRect().left);
      assert.ok(collapsedBounds.labelRight <= collapsedBounds.dockRight + 0.5, JSON.stringify(collapsedBounds));
      assert.ok(collapsedBounds.labelRight <= collapsedMenuLeft + 0.5, JSON.stringify({ collapsedBounds, collapsedMenuLeft }));
    }
    if (release && zoom === 1.5) await page.screenshot({ path: path.join(proof, 'after.png') });
    assert.equal(await page.locator('.studio-remote-execution').isVisible(), false);
    if (release) {
      await page.evaluate(() => window.showRemote());
      const marker = page.locator('.studio-remote-execution');
      await marker.waitFor();
      assert.equal(await marker.textContent(), remoteLabel);
      const bounds = await page.evaluate(() => {
        const box = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
        const title = document.querySelector('.studio-release-project-name');
        const text = document.querySelector('.studio-remote-execution > span:last-child');
        return { dock: box('.studio-steam-window-chrome'), title: box('.studio-release-project-name'),
          marker: box('.studio-remote-execution'), clippedTitle: title.scrollWidth > title.clientWidth,
          clippedMarker: text.scrollWidth > text.clientWidth };
      });
      assert.ok(bounds.clippedTitle && !bounds.clippedMarker, JSON.stringify(bounds));
      assert.ok(bounds.marker.top >= bounds.title.bottom - 0.5 && bounds.marker.bottom <= bounds.dock.bottom, JSON.stringify(bounds));
      assert.ok(bounds.marker.left >= 70 && bounds.marker.right <= bounds.dock.right, JSON.stringify(bounds));
      assert.ok(Math.abs(bounds.dock.height - 52 * zoom) < 1, JSON.stringify(bounds));
      await page.screenshot({ path: path.join(proof, `remote-${zoom}.png`) });
    }
    await frame.addStyleTag({ content: kanbanCss });
    await frame.evaluate(() => document.querySelector('#app').classList.add('kanban-app'));
    const kanban = await geometry(); assert.ok(Math.abs(kanban.tool.center - kanban.entryCenter) < 1, JSON.stringify(kanban));
    // Simulate the Windows overlay fallback in a browser with no native titlebar-area env values.
    await page.evaluate(() => {
      document.querySelector('.monaco-workbench').classList.replace('mac', 'windows');
      const buttons = document.createElement('div');
      buttons.className = 'window-controls-container wco-enabled';
      document.querySelector('.studio-steam-tools-chrome').append(buttons);
    });
    const system = page.locator('.window-controls-container');
    await system.waitFor();
    const box = await system.boundingBox();
    assert.ok(Math.abs(box.width - 138) <= 1 && Math.abs(box.x + box.width - width) <= 1, JSON.stringify(box));
    const tools = await page.locator('.studio-steam-toggle-tools').boundingBox();
    assert.ok(tools.x + tools.width <= box.x + 1);
    await frame.waitForFunction(scale => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--studio-window-chrome-right')) * scale >= 138, zoom);
    await page.evaluate(() => document.querySelector('.monaco-workbench').classList.add('fullscreen'));
    await system.waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
    await page.close();
  }
  await writeFile(path.join(proof, 'geometry.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify({ headless: true, scenarios: results.length, proof, results }, null, 2));
} finally { await browser.close(); }
