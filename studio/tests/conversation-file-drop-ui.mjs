// Drag through Chromium's native data store, the Studio webview and the shared Bot composer.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import { projectFrameHtml } from '../extensions/studio-workstation/src/workflow-webview.ts';
import { settingsThemeCss } from './settings-ui-fixture.mjs';

const kernel = path.resolve(import.meta.dirname, '../upstream/vscode');
const cli = path.resolve(import.meta.dirname, '../../cli');
const host = await build({
  stdin: {
    resolveDir: kernel,
    loader: 'ts',
    contents: `
  import { FolderBrowser } from './src/vs/workbench/browser/studioFolderBrowser.ts';
  import { WebviewElement } from './src/vs/workbench/contrib/webview/browser/webviewElement.ts';
  import { workbenchInstantiationService } from './src/vs/workbench/test/browser/workbenchTestServices.ts';
  import { IFileService } from './src/vs/platform/files/common/files.ts';
  import { DisposableStore } from './src/vs/base/common/lifecycle.ts';
  import { Event } from './src/vs/base/common/event.ts';
  import { URI } from './src/vs/base/common/uri.ts';
  import { ExtensionIdentifier } from './src/vs/platform/extensions/common/extensions.ts';
  const life = new DisposableStore(), services = workbenchInstantiationService({}, life);
  const files = services.get(IFileService);
  files.getProvider=()=>({readdir:async()=>[['资料',2],['a #.txt',1],['src',2],['notes.txt',1]]});
  files.createWatcher=()=>({onDidChange:Event.None,dispose(){}});
  files.stat=async()=>({mtime:1700000000000,size:512});
  files.hasCapability=()=>false;
  const labels={name:'Name',type:'Type',modified:'Date Modified',size:'Size',back:'Back',forward:'Forward',up:'Up',refresh:'Refresh',
    filter:'Filter',list:'List',grid:'Icons',folder:'Folder',file:'File',loading:'Loading',oneItem:'1 item',itemCount:'{0} items',selectedCount:'{0} selected',readError:'Error'};
  life.add(services.createInstance(FolderBrowser, document.querySelector('#tools'), { uri: URI.file('/project'), name: 'project' }, { labels, openFile: async () => {} }));
  class BotWebview extends WebviewElement {
    get platform() { return 'electron'; }
    webviewContentEndpoint() { return location.origin; }
  }
  const webview = life.add(services.createInstance(BotWebview,{providedViewType:'studio.launchpadBotChat',title:'Bot',options:{},contentOptions:{},extension:undefined},
    {onThemeDataChanged:Event.None,getWebviewThemeData:()=>({styles:{},activeTheme:'vscode-light',themeLabel:'Light',themeId:'test'})}));
  // Match Launchpad's order: mount the empty view, then resolve the Studio provider.
  webview.mountTo(document.querySelector('.chat'), window);
  webview.extension = {id:new ExtensionIdentifier('studio.studio-workstation')};
  window.closeViews=()=>life.dispose();
`,
  },
  tsconfig: kernel + '/src/tsconfig.json',
  bundle: true,
  write: false,
  outfile: 'host.js',
  target: 'es2022',
  format: 'esm',
  loader: { '.svg': 'dataurl', '.ttf': 'dataurl', '.png': 'dataurl' },
});
const ui = await build({
  entryPoints: [path.join(cli, 'src/web/ui/main.ts')],
  bundle: true,
  write: false,
  outfile: 'chat.js',
  loader: { '.svg': 'dataurl' },
  platform: 'browser',
  target: 'es2022',
});
const assets = new Map([...host.outputFiles, ...ui.outputFiles].map((f) => ['/' + path.basename(f.path), f.contents]));
assets.set('/theme.css', await readFile(path.join(cli, 'src/web/theme.css')));
for (const file of ['codicon.css', 'codicon.ttf'])
  assets.set('/' + file, await readFile(path.join(cli, 'node_modules/@vscode/codicons/dist', file)));
const browser = await chromium.launch({ channel: process.env.STEAMHARNESS_UI_BROWSER ?? 'chrome', headless: true });
try {
  for (const [language, theme] of [
    ['zh-cn', 'light'],
    ['en', 'dark'],
  ]) {
    const page = await browser.newPage({ viewport: { width: 1300, height: 760 } });
    const errors = [],
      requests = [];
    page.on('pageerror', (e) => {
      console.error(e.stack);
      errors.push(e.message);
    });

    page.setDefaultTimeout(6000);
    const projectUri = 'file:///project',
      id = crypto.randomUUID();
    const frame = projectFrameHtml(
      'http://localhost:4002/chat',
      'Bot',
      projectUri,
      theme,
      crypto.randomUUID(),
      language,
      undefined,
      'restore',
      false,
      false,
      true,
      undefined,
      { botChats: true, localFilePaths: true }
    );
    await page.addInitScript(
      ({ id, projectUri }) => {
        // Stand in for the Electron shell. The real Studio wrapper and CLI run on separate origins.
        if (location.pathname === '/index.html') {
          const params = new URLSearchParams(location.search);
          const { port1, port2 } = new MessageChannel();
          port2.onmessage = ({ data }) => {
            if (data.channel === 'message')
              dispatchEvent(new MessageEvent('message', { origin: location.origin, source: parent, data: data.args.message }));
          };
          window.acquireVsCodeApi = () => ({
            getState() {},
            setState() {},
            postMessage(message) {
              if (message.type === 'workflow-drop-target') window.activeDrop = message.target;
              port2.postMessage({ channel: 'onmessage', data: { message } });
            },
          });
          parent.postMessage(
            { channel: 'webview-ready', target: params.get('id'), data: { mountId: params.get('mountId'), keyEventToken: crypto.randomUUID() } },
            location.origin,
            [port1]
          );
        }
        // Keep the project entirely in memory. No account, filesystem or model is involved.
        if (location.pathname === '/chat') {
          const project = {
            id: 'project',
            uri: projectUri,
            folderPath: '/project',
            name: 'Project',
            projectType: 'bot',
            entryId: 'main',
            defaultEntry: 'main',
            entries: [{ entryId: 'main', name: 'Main', type: 'bot', root: '.', entry: 'index.ts' }],
            fields: [],
            entrypoints: [],
          };
          window.EventSource = class extends EventTarget {
            constructor() {
              super();
              queueMicrotask(() =>
                this.onmessage({
                  data: JSON.stringify({
                    type: 'state',
                    project,
                    activeId: id,
                    sessions: [{ id, title: 'Chat', messages: [], draft: { text: '', attachments: [] } }],
                    running: false,
                    conversationAccess: { readOnly: false },
                  }),
                })
              );
            }
            close() {}
          };
        }
      },
      { id, projectUri }
    );
    await page.route('**/*', async (route) => {
      const req = route.request(),
        name = new URL(req.url()).pathname;
      const html = (body) => route.fulfill({ contentType: 'text/html; charset=utf-8', body });
      if (name === '/')
        return html(
          `<!doctype html><link rel="stylesheet" href="/host.css"><style>${settingsThemeCss(theme)}body{margin:0;display:grid;grid-template-columns:1fr 480px;height:100vh}#tools,.chat{min-height:0;min-width:0;height:100%;position:relative}</style><body class="monaco-workbench"><div class="chat"></div><div id="tools"></div><script type=module src="/host.js"></script></body>`
        );
      if (name === '/index.html') return html(frame.replace('<html lang=', '<html data-vscode-native-clipboard="1" lang='));
      if (name === '/chat')
        return html(
          `<!doctype html><html lang="${language}" data-theme="${theme}"><head><link rel="stylesheet" href="/theme.css"><link rel="stylesheet" href="/chat.css"><link rel="stylesheet" href="/codicon.css"></head><body><div id="app"></div><script type="module" src="/chat.js"></script></body></html>`
        );
      if (name === '/api/session' || name === '/api/conversation-page') return route.fulfill({ json: {} });
      if (name === '/api/message') {
        const m = req.postDataJSON(),
          { requestId } = m;
        requests.push(m);
        const messages = [];
        if (m.type === 'resolve-paths')
          messages.push({
            type: 'path-references',
            requestId,
            sessionId: id,
            projectUri,
            references: m.paths.map((uri) => {
              const path = decodeURIComponent(new URL(uri).pathname),
                name = path.split('/').at(-1);
              return { path, name, kind: name.includes('.') ? 'file' : 'directory' };
            }),
          });
        if (m.type === 'navigate') messages.push({ type: 'navigated', requestId, activeId: id });
        if (m.type === 'conversation-draft') messages.push({ type: 'conversation-draft-saved', requestId, sessionId: id, projectUri });
        return route.fulfill({ json: { messages } });
      }
      if (!assets.has(name)) return route.abort();
      return route.fulfill({
        body: Buffer.from(assets.get(name)),
        contentType: name.endsWith('.css') ? 'text/css' : name.endsWith('.js') ? 'text/javascript' : 'font/ttf',
      });
    });
    try {
      await page.goto('http://localhost:4001/');
      const row = (name) => page.locator('.sf-item').filter({ hasText: name });
      await row('a #.txt').waitFor();
      await page.waitForFunction(() => document.querySelector('iframe.webview')?.contentWindow?.activeDrop);
      const chat = page.frameLocator('iframe.webview').frameLocator('#workflow-frame');
      const composer = chat.locator('#message'),
        tags = chat.locator('#draft-attachments .path-reference-name');
      await composer.fill('Draft');
      async function drop(name, count) {
        const box = await composer.boundingBox();
        const src = await row(name).boundingBox();
        // Drag across the iframe boundary. A synthetic drop would miss Chromium's file: URI filtering.
        await page.mouse.move(src.x + 32, src.y + src.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 14 });
        await page.mouse.up();
        await tags.nth(count - 1).waitFor();
        await page.waitForFunction(() => document.querySelector('iframe.webview').contentWindow.activeDrop);
        assert.notEqual(await page.locator('iframe.webview').evaluate((frame) => frame.style.pointerEvents), 'none');
        assert.equal(await composer.inputValue(), 'Draft');
      }
      await drop('a #.txt', 1);
      await drop('资料', 2);
      await page.locator('.sf-grid').click();
      await row('src').click();
      await row('notes.txt').click({ modifiers: ['ControlOrMeta'] });
      await drop('src', 4);
      assert.deepEqual(await tags.allTextContents(), ['a #.txt', '资料', 'src', 'notes.txt']);
      assert.deepEqual(
        requests.filter((m) => m.type === 'resolve-paths').map((m) => m.paths),
        [['file:///project/a%20%23.txt'], ['file:///project/%E8%B5%84%E6%96%99'], ['file:///project/src', 'file:///project/notes.txt']]
      );
      assert.equal(
        requests.some((m) => ['import-drop', 'upload', 'send'].includes(m.type)),
        false
      );
      assert.equal(await page.locator('.sf-item').count(), 4);
      assert.deepEqual(errors, []);
      await page.evaluate(() => window.closeViews());
      console.log(language, theme, 'Tools file, folder and mixed selection reached the Bot draft');
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
