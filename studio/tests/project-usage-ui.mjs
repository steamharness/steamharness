import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';

const kernel = fileURLToPath(new URL('../upstream/vscode/', import.meta.url));
const codicons = fileURLToPath(new URL('../node_modules/@vscode/codicons/dist/codicon.css', import.meta.url));
const bundle = await build({ stdin: { resolveDir: kernel, sourcefile: 'usage-fixture.ts', contents: `
  export { StudioStartView } from './src/vs/workbench/browser/parts/editor/studioStart.ts';
  export { StudioLaunchpadView } from './src/vs/workbench/browser/studioLaunchpadView.ts';
  export { StudioWebBotCredentials } from './src/vs/workbench/browser/studioWebBotCredentials.ts';
  export { StudioDesktopBotCredentials } from './src/vs/workbench/electron-browser/studioDesktopBotCredentials.ts';
  export { mountStudioCredentials } from './src/vs/workbench/browser/studioBotDialog.ts';
  export { StudioWebSecretStorageProvider } from './src/vs/workbench/services/secrets/browser/studioWebSecretStorageProvider.ts';
  export { CommandsRegistry } from './src/vs/platform/commands/common/commands.ts';
  export { Event } from './src/vs/base/common/event.ts';
  export { projectUsageBridge } from './src/vs/workbench/browser/studioProjectUsage.ts';
  export { projectRuntimeDependencyReader } from './src/vs/workbench/browser/studioProjectDetails.ts';
  export { InMemoryStorageService } from './src/vs/platform/storage/common/storage.ts';
  import ${JSON.stringify(codicons)};
  import './src/vs/workbench/browser/media/studioLaunchpad.css';` },
  bundle: true, platform: 'browser', format: 'iife', globalName: 'usageFixture', write: false, outdir: 'unused', loader: { '.ttf': 'dataurl', '.woff2': 'dataurl' } });
const script = bundle.outputFiles.find(file => file.path.endsWith('.js')).text;
const styles = bundle.outputFiles.find(file => file.path.endsWith('.css')).text;
const managementBundle = await build({ entryPoints: [fileURLToPath(new URL('../../cli/src/web/ui/bot-management-standalone.ts', import.meta.url))],
  bundle: true, platform: 'browser', format: 'iife', write: false, outdir: 'unused' });
const panelScript = managementBundle.outputFiles.find(file => file.path.endsWith('.js')).text;
const panelStyles = managementBundle.outputFiles.find(file => file.path.endsWith('.css')).text;

const browser = await chromium.launch({ headless: true, executablePath: process.env.STUDIO_START_TEST_BROWSER_PATH || undefined });
try {
  for (const [language, light] of [['en', false], ['zh-cn', true]]) {
    const zh = language === 'zh-cn';
    const page = await browser.newPage({ viewport: { width: 1120, height: 840 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('http://localhost/launchpad-fixture', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Launchpad fixture</title>' }));
    await page.route('http://localhost/launchpad-bot', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="${language}">
      <style>${panelStyles}</style><script>window.acquireVsCodeApi = () => ({postMessage: message => parent.postMessage(message, '*')});</script>
      <script defer src="/launchpad-bot.js"></script><body></body></html>` }));
    await page.route('http://localhost/launchpad-bot.js', route => route.fulfill({ contentType: 'application/javascript', body: panelScript }));
    await page.goto('http://localhost/launchpad-fixture');
    await page.setContent(`<style>
      :root { --vscode-foreground: ${light ? '#222' : '#ddd'}; --vscode-descriptionForeground: ${light ? '#555' : '#aaa'};
        --vscode-editor-background: ${light ? '#fff' : '#1f1f1f'}; --vscode-sideBar-background: ${light ? '#f6f6f6' : '#252526'};
        --vscode-panel-border: ${light ? '#ddd' : '#393939'}; --vscode-widget-border: ${light ? '#d0d4d9' : '#4a4d54'};
        --vscode-focusBorder: #007acc; --vscode-button-background: #006ab1; }
      body { margin: 0; } .monaco-workbench { position: fixed; inset: 0; overflow: auto; background: var(--vscode-editor-background); }
      .studio-launchpad { position: fixed; inset: 0; } #overview { height: 100%; }
      </style><div class="monaco-workbench ${light ? 'vs' : 'vs-dark'}"><div id="launchpad"></div><div id="overview" hidden></div></div>`);
    await page.evaluate(value => { window._VSCODE_NLS_LANGUAGE = value; }, language);
    await page.addStyleTag({ content: styles });
    await page.addScriptTag({ content: script });
    await page.evaluate(() => {
      const { StudioLaunchpadView, StudioStartView, StudioWebBotCredentials, StudioWebSecretStorageProvider, CommandsRegistry, Event,
        projectUsageBridge, projectRuntimeDependencyReader, InMemoryStorageService } = window.usageFixture;
      const unusedQuickInput = { createQuickPick() { throw new Error('Project details do not invoke Launchpad search.'); } };
      const projects = ['Aggregate', 'Other'].map(name => ({ name, kind: 'folder', uri: `file:///${name}`, path: `/${name}`, distribution: 'source',
        projectId: name, projectType: 'bot', version: '1.2.3', entries: [{ entryId: 'agent', type: 'bot', name: 'Agent', primary: true }] }));
      const assistant = { name: 'Project Assistant', kind: 'folder', uri: 'file:///Assistant', path: '/Assistant', distribution: 'release', builtin: true,
        projectId: 'a3aca697-b086-459b-84e4-d357ad2d9fb2', entries: [{ entryId: 'main', type: 'bot', name: 'Assistant', primary: true },
          { entryId: 'studio-control', type: 'workflow', name: 'Studio Control' }] };
      const requests = window.requests = [], cancelled = window.cancelled = [], clipboard = window.clipboard = [];
      const commands = { async executeCommand(command, arg) {
        if (command === 'studio.internalProjectRuntimeDependencies') return [
          { name: 'steamharness', source: 'npm', installed: '0.2.8' },
          { name: '@steamharness/cli', source: 'vendor', installed: '0.2.9', archive: { version: '0.2.9', sha256: 'ad'.repeat(32) } },
        ];
        if (command !== 'studio.internalProjectUsage') return;
        if (arg.cancel) { cancelled.push(arg.id); return; }
        return new Promise((resolve, reject) => requests.push({ ...arg, resolve, reject }));
      } };
      const clip = { async writeText(value) { clipboard.push(value); } };
      const storage = new InMemoryStorageService();
      const memoryPath = window.memoryPath = '/support/Studio/runtime/' + 'directory-'.repeat(12) + '/memory.sqlite';
      window.resolveUsage = (uri, bytes, parts = ['runtime', 'directory'], directoryState = 'ok') => {
        for (const reading of requests.filter(item => !item.done && item.uri === uri && parts.includes(item.part))) {
          reading.done = true;
          const usage = reading.part === 'directory' ? { state: directoryState, bytes, path: '/Aggregate', files: 1200, directories: 11,
            folders: Array.from({ length: 10 }, (_, i) => ({ name: `folder-${i + 1}`, state: 'ok', bytes: (10 - i) * 1024 })) } : {
            state: 'partial', size: { state: 'ok', bytes: 225280 }, location: '/support/Studio', entries: [
              { entryId: 'agent', name: 'Agent', type: 'bot', conversation: { state: 'ok', bytes: 24576, sessions: 3, messages: 21 },
                memory: { state: 'ok', bytes: 24576, records: 1, location: memoryPath, created: true } },
              { entryId: 'workflow', name: 'Workflow A', type: 'workflow', workflow: { state: 'ok', bytes: 1024, runs: 9, lastRunAt: 1700000000000 } },
              { entryId: 'board', name: 'Board', type: 'kanban', kanban: { state: 'ok', bytes: 12288, location: '/Aggregate/board/dist' } },
              { entryId: 'remote', name: 'Hosted', type: 'kanban', kanban: { state: 'hosted' } },
              { entryId: 'shared', name: 'Shared', type: 'kanban', kanban: { state: 'shared' } },
              { entryId: 'unbuilt', name: 'Unbuilt', type: 'kanban', kanban: { state: 'unbuilt' } },
            ] };
          reading.resolve({ part: reading.part, usage, measuredAt: Date.now() });
        }
      };
      window.failUsage = uri => {
        for (const reading of requests.filter(item => !item.done && item.uri === uri)) {
          reading.done = true;
          if (reading.part === 'directory') {
            reading.resolve({ part: reading.part, usage: { state: 'unavailable', folders: [] }, measuredAt: Date.now() });
          } else { reading.reject(new Error('Extension host unavailable')); }
        }
      };
      const view = new StudioLaunchpadView(window._VSCODE_NLS_LANGUAGE, { usage: projectUsageBridge(commands, clip, storage),
        readRuntimeDependencies: projectRuntimeDependencyReader(commands),
        hoverService: { setupDelayedHover: () => ({ dispose() {} }) } }, unusedQuickInput);
      const state = { recent: projects, windows: [], canCreate: false, platform: false, notices: [], notificationUnread: false };
      document.getElementById('launchpad').append(view.element);
      view.update(state);
      window.view = view;
      window.updateWindowState = () => view.update({ ...state, windows: [{ ...projects[0], windowId: 5 }] });
      let overviewView;
      window.showOverview = folder => {
        if (overviewView) { overviewView.dispose(); }
        else { view.dispose(); view.element.remove(); }
        const host = document.getElementById('overview');
        host.hidden = false;
        const project = { ...projects[0], folderPath: projects[0].path, defaultEntry: 'agent', projectType: 'bot',
          entries: projects[0].entries.map(entry => ({ ...entry, available: true, projectType: entry.type })) };
        const service = { state: { version: 1, labels: { overview: 'Overview' }, recent: [], pending: [], hasWorkspace: true,
          projects: folder ? [] : [project], workspaceFolders: folder ? [folder] : [] },
          setupLogs: new Map(), onDidChange: Event.None, onDidChangeSetupLog: Event.None, setVisible() {} };
        overviewView = new StudioStartView(host, service, commands, clip, storage, { getContextKeyValue: () => undefined, onDidChangeContext: Event.None });
      };
      window.showCredentialFixture = () => {
        overviewView?.dispose();
        document.getElementById('overview').hidden = true;
        const requests = window.credentialRequests = [];
        const zh = window._VSCODE_NLS_LANGUAGE === 'zh-cn';
        const folderBot = { uri: 'file:///FolderBot.code-workspace', kind: 'workspace', name: 'Folder Bot', path: '/projects/Folder Bot',
          projectType: 'bot', managed: true, entries: [assistant.entries[0]] };
        const library = new StudioLaunchpadView(window._VSCODE_NLS_LANGUAGE, {
          hoverService: { setupDelayedHover: () => ({ dispose() {} }) },
          project: () => { throw new Error('Bot management opened a project.'); },
          mountBotManagement: (kind, project, entryId, modal) => {
            window.managementTarget = [kind, project.uri, entryId];
            const frame = document.createElement('iframe');
            frame.src = 'http://localhost/launchpad-bot';
            frame.style.cssText = 'display:block; width:100%; height:100%; border:0';
            const receive = event => {
              if (event.source !== frame.contentWindow) return;
              const message = event.data;
              const post = value => frame.contentWindow.postMessage(value, '*');
              if (message.type === 'init') post({ type: 'init', kind, status: 'ready', name: 'Project Assistant' });
              if (message.type === 'ready') {
                if (window.deferManagement) { window.releaseManagement = () => modal.ready(); } else { modal.ready(); }
              }
              if (message.type === 'close') modal.close();
              if (message.type === 'request') {
                const artifact = { id: 'ba_' + 'a'.repeat(32), name: 'Summary.txt', title: 'Summary', size: 4, createdAt: '2026-11-26T00:00:00Z' };
                const json = kind === 'settings' ? message.request.input.action === 'get' ? { entry: { name: 'report.columns', scope: 'bot', revision: 'v1', definition: { value: 1 } } } : { entries: [{ name: 'report.columns', scope: 'bot', revision: 'v1' }] } : kind === 'artifacts' ? { artifacts: [artifact] } : { memories: [], categories: [] };
                post({ type: 'response', id: message.id, result: { status: 200, json } });
              }
            };
            window.addEventListener('message', receive);
            modal.lifetime.add({ dispose: () => { window.removeEventListener('message', receive); frame.remove(); } });
            modal.surface.append(frame);
          },
          detailActions: async (project, source) => project.uri === folderBot.uri ? (source === 'local' ? [
            ['profile', zh ? '分身档案…' : 'Profile…', 'settings-gear'], ['clone', zh ? '复制分身…' : 'Clone…', 'copy'],
            ['export', zh ? '导出模板…' : 'Export template…', 'export'], ['import', zh ? '导入模板…' : 'Import template…', 'cloud-upload'],
          ] : [['contact', zh ? '添加到 IM 通讯录' : 'Add to IM contacts', 'comment-discussion']])
            .map(([id, label, icon]) => ({ id, label, icon })) : undefined,
          openBotCredentials: (project, entryId, modal) => {
            requests.push([project.uri, entryId]);
            window.usageFixture.mountStudioCredentials(modal, async key => {
              if (window.useDesktopCredentials) {
                window.desktopOutlet = key;
                return CommandsRegistry.getCommand('studio.internalShowDesktopBotCredentials').handler(undefined, crypto.randomUUID());
              }
              if (window.useWebCredentials) return CommandsRegistry.getCommand('studio.internalShowWebBotCredentials').handler(undefined, crypto.randomUUID(), project.name, key);
            });
          },
        }, unusedQuickInput);
        const parent = document.createElement('dialog'); parent.id = 'fixture-project-details'; parent.setAttribute('aria-label', 'Project details');
        parent.style.cssText = 'position:fixed; inset:0; margin:0; padding:0; border:0; width:100vw; height:100dvh; max-width:none; max-height:none';
        parent.append(library.element); document.getElementById('launchpad').append(parent); parent.showModal();
        const prefix = 'web-bot-credentials:v1:' + '1'.repeat(64) + ':';
        const vault = new StudioWebSecretStorageProvider('/credential-fixture');
        window.credentialActions = [];
        window.readFixtureCredential = alias => vault.get(`${prefix}structured:${alias}`);
        const desktopRows = Array.from({ length: 5 }, (_, index) => ({ name: `desktop-${index}`, kind: 'api-key' }));
        new window.usageFixture.StudioDesktopBotCredentials({ mainContainer: document.querySelector('.monaco-workbench') }, { async executeCommand(command, id, input) {
          if (command !== 'studio.internalDesktopBotCredentialAction' || !id) throw Error('Desktop manager invoked an unexpected command');
          if (input.action === 'open') {
            const pair = await crypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1,0,1]), hash: 'SHA-256' }, true, ['wrapKey','unwrapKey']);
            return { name: 'Project Assistant', outlet: window.desktopOutlet, publicKey: await crypto.subtle.exportKey('jwk', pair.publicKey) };
          }
          if (input.action === 'prepare') return { status: 'ready' };
          if (input.action === 'delete') desktopRows.splice(desktopRows.findIndex(slot => slot.name === input.name && slot.kind === input.kind), 1);
          if (input.action === 'add') {
            if ('value' in input || input.envelope.status !== 'sealed') throw Error('Unsealed credential submission');
            desktopRows.push({ name: input.name, kind: input.kind });
          }
          return { status: 'ok', rows: desktopRows };
        } }, { onDidChangeTrust: Event.None, onDidChangeTrustedFolders: Event.None, isWorkspaceTrusted: () => true });
        new StudioWebBotCredentials('fixture', { mainContainer: document.querySelector('.monaco-workbench') }, { async executeCommand(command, id, ...args) {
          if (args.length) throw new Error('Credential values or extra arguments crossed the command bridge');
          if (command === 'studio.internalCloseWebBotCredentials') return;
          if (command !== 'studio.internalWebBotCredentialScope') throw new Error('Unexpected credential command');
          return prefix;
        } }, { onDidChangeTrust: Event.None, onDidChangeTrustedFolders: Event.None, isWorkspaceTrusted: () => true }, {}, {
          type: 'persisted', keys: () => vault.keys(), set: async (key, value) => { window.credentialActions.push(['set', value.length]); await vault.set(key, value); },
          delete: async key => { window.credentialActions.push(['delete']); await vault.delete(key); },
        });
        library.update({ ...state, platform: true, account: { signedIn: true }, recent: [folderBot], builtinProjects: [assistant] });
        library.select('library', assistant.uri);
        window.showManagedActions = () => library.select('library', folderBot.uri);
      };
    });
    assert.equal(await page.locator('.lp-project-usage').count(), 0);
    await page.evaluate(() => window.view.select('library', 'file:///Aggregate'));
    const panel = page.locator('.lp-project-usage');
    await panel.getByRole('heading', { name: zh ? '本机用量' : 'Local usage' }).waitFor();
    const dependencies = page.locator('.lp-detail-runtime');
    await dependencies.getByRole('heading', { name: zh ? '运行依赖' : 'Runtime dependencies' }).waitFor();
    const hash = dependencies.getByText('ad'.repeat(32), { exact: true });
    await hash.waitFor();
    assert.equal(await dependencies.locator('dd').first().textContent(), '0.2.8');
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 410, height: viewport.height });
    assert.ok(await hash.evaluate(element => [...element.getClientRects()].every(rect => rect.right <= element.closest('dd').getBoundingClientRect().right + 1)));
    await page.setViewportSize(viewport);
    assert.equal(await panel.evaluate(element => element.nextElementSibling.className), 'lp-detail-entries');
    const status = panel.getByRole('status');
    assert.equal(await status.textContent(), zh ? '正在统计…' : 'Measuring…');
    await page.waitForFunction(() => window.requests.length === 2);
    await page.evaluate(() => window.resolveUsage('file:///Aggregate', 4096, ['runtime']));
    await panel.getByText('24 KiB', { exact: true }).first().waitFor();
    assert.match(await panel.innerText(), zh ? /3 个会话 · 21 条消息/u : /3 sessions · 21 messages/u);
    await page.evaluate(() => window.resolveUsage('file:///Aggregate', 4096, ['directory'], 'partial'));
    const workingSize = panel.locator('.lp-usage-metric').first();
    await workingSize.getByText('≥ 4 KiB', { exact: true }).waitFor();
    const folders = panel.locator('details').first();
    await folders.locator('summary').click();
    assert.equal(await folders.locator('.lp-usage-folders dt').count(), 8);
    await folders.getByRole('button', { name: zh ? '显示全部' : 'Show all' }).click();
    assert.equal(await folders.locator('.lp-usage-folders dt').count(), 10);
    const entries = panel.locator('details').last();
    await entries.locator('summary').click();
    await entries.getByRole('button', { name: zh ? '复制路径: 记忆数据库' : 'Copy path: Memory database' }).click();
    assert.deepEqual(await page.evaluate(() => window.clipboard), [await page.evaluate(() => window.memoryPath)]);
    for (const label of zh ? ['托管数据未统计', '共用目录', '未构建'] : ['Hosted data excluded', 'Shared directory', 'Not built']) {
      assert.equal(await entries.getByText(label, { exact: true }).isVisible(), true);
    }
    await page.evaluate(() => { window.finishedUsage = document.querySelector('.lp-project-usage'); window.updateWindowState(); });
    assert.equal(await panel.evaluate(element => element === window.finishedUsage && element.querySelector('details').open), true);
    const refresh = panel.getByRole('button', { name: zh ? '刷新用量' : 'Refresh usage' });
    await refresh.click();
    assert.equal(await refresh.getAttribute('aria-disabled'), 'true');
    assert.equal(await workingSize.getByText('≥ 4 KiB', { exact: true }).isVisible(), true);
    await page.evaluate(() => {
      window.view.select('library', 'file:///Other');
      window.resolveUsage('file:///Aggregate', 65536);
    });
    assert.equal(await workingSize.locator('.lp-usage-value').textContent(), '—');
    assert.equal(await page.evaluate(() => window.cancelled.length), 2);
    await page.waitForFunction(() => window.requests.length === 6);
    await page.evaluate(() => window.view.select('profile'));
    assert.equal(await page.evaluate(() => window.cancelled.length), 4);

    // Reopening within the old freshness window renders the partial snapshot synchronously,
    // but starts a real refresh. Neither cancelled nor unavailable results replace it.
    await page.evaluate(() => window.view.select('library', 'file:///Aggregate'));
    assert.equal(await status.textContent(), zh ? '正在更新…' : 'Updating…');
    assert.equal(await workingSize.locator('.lp-usage-value').textContent(), '≥ 4 KiB');
    assert.equal(await panel.getByText('24 KiB', { exact: true }).first().isVisible(), true);
    await page.waitForFunction(() => window.requests.length === 8);
    await page.evaluate(() => window.failUsage('file:///Aggregate'));
    await status.getByText(zh ? '更新失败，显示上次结果' : 'Update failed; showing previous data', { exact: true }).waitFor();
    assert.equal(await workingSize.locator('.lp-usage-value').textContent(), '≥ 4 KiB');
    assert.equal(await panel.getByText('24 KiB', { exact: true }).first().isVisible(), true);
    await page.setViewportSize({ width: 410, height: 840 });
    assert.equal(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1), true);
    await page.setViewportSize({ width: 1120, height: 840 });

    await refresh.click();
    await page.evaluate(() => window.resolveUsage('file:///Aggregate', 8192));
    await page.waitForFunction(() => document.activeElement?.dataset.key?.endsWith(':refresh'));
    await workingSize.getByText('8 KiB', { exact: true }).waitFor();
    if (process.env.STUDIO_USAGE_SCREENSHOTS) await panel.screenshot({ path: `${process.env.STUDIO_USAGE_SCREENSHOTS}/usage-${language}.png` });
    await page.setViewportSize({ width: 410, height: 840 });
    assert.equal(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1), true);

    await page.evaluate(() => {
      window.view.select('profile');
      window.view.select('library', 'file:///Other');
      window.view.select('library', 'file:///Aggregate');
    });
    assert.equal(await workingSize.locator('.lp-usage-value').textContent(), '8 KiB');
    await page.waitForFunction(() => window.requests.length === 12);
    assert.deepEqual(await page.evaluate(() => window.requests.slice(-2).map(({ uri, refresh }) => [uri, refresh])),
      [['file:///Aggregate', true], ['file:///Aggregate', true]]);

    // An independent detail view/bridge reads the same saved profile values.
    await page.evaluate(() => window.showOverview());
    const overview = page.locator('#overview .lp-usage-metric').first();
    assert.equal(await overview.locator('.lp-usage-value').textContent(), '8 KiB');
    await page.waitForFunction(() => window.requests.length === 14);
    await page.evaluate(() => window.resolveUsage('file:///Aggregate', 16384));
    await overview.getByText('16 KiB', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.requests.every(({ refresh }) => refresh === true)), true);

    const folderPath = '/projects/' + 'long-folder-'.repeat(16) + '/files';
    const folder = { uri: `file://${folderPath}`, name: 'files', path: folderPath };
    await page.evaluate(folder => window.showOverview(folder), folder);
    const folderDetails = page.locator('#overview .lp-project-details');
    await folderDetails.getByRole('heading', { name: 'files', exact: true }).waitFor();
    await page.waitForFunction(uri => window.requests.filter(item => item.uri === uri).length === 2, folder.uri);
    await page.evaluate(folder => {
      for (const reading of window.requests.filter(item => item.uri === folder.uri)) {
        const usage = reading.part === 'directory' ? { state: 'ok', bytes: 4096, files: 7, directories: 0, path: folder.path, folders: [] }
          : { state: 'not-project', size: { state: 'ok', bytes: 0 }, entries: [] };
        reading.resolve({ part: reading.part, usage, measuredAt: Date.now() });
      }
    }, folder);
    await folderDetails.getByText('4 KiB', { exact: true }).waitFor();
    assert.equal(await folderDetails.locator('.lp-detail-location').textContent(), folderPath);
    assert.equal(await folderDetails.locator('.lp-detail-actions, .lp-detail-runtime, .lp-detail-entries').count(), 0);
    assert.ok(await folderDetails.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await page.setViewportSize({ width: 1120, height: 840 });
    await page.evaluate(() => window.showCredentialFixture());
    const credentialTitle = zh ? '凭据管理' : 'Credential management';
    const details = page.locator('.lp-project-details:visible');
    await details.getByRole('heading', { name: 'Project Assistant' }).waitFor();
    const management = details.getByRole('region', { name: zh ? 'Bot 管理' : 'Bot management', exact: true });
    const credentialButton = management.getByRole('button', { name: credentialTitle, exact: true });
    assert.equal(await page.evaluate(() => window.credentialRequests.length), 0);
    await credentialButton.click();
    const shell = page.locator('.lp-bot-modal[open]');
    const retry = shell.getByRole('button', { name: zh ? '重试' : 'Try again' }); await retry.waitFor();
    const bounds = await shell.boundingBox();
    assert.deepEqual(await page.evaluate(() => window.credentialRequests), [['file:///Assistant', 'main']]);
    await page.evaluate(() => { window.useDesktopCredentials = true; });
    await retry.click();
    const credentialDialog = shell;
    const saveCredential = credentialDialog.getByRole('button', { name: zh ? '保存凭据' : 'Save credential', exact: true });
    const add = credentialDialog.getByRole('button', { name: zh ? '添加凭据' : 'Add credential' });
    await add.click();
    await credentialDialog.getByLabel(zh ? '别名' : 'Alias').fill('desktop-fixture');
    await credentialDialog.locator('input[type=password]').fill('fixture-only');
    await saveCredential.click();
    await credentialDialog.getByRole('button', { name: zh ? '下一页' : 'Next page' }).click();
    const last = credentialDialog.getByText('desktop-fixture', { exact: true }); await last.waitFor();
    assert.equal(await credentialDialog.getByRole('listitem').count(), 1);
    await add.click(); await credentialDialog.getByRole('button', { name: zh ? '返回凭据管理' : 'Back to Credential management' }).click();
    await last.click(); await credentialDialog.getByRole('button', { name: zh ? '取消' : 'Cancel', exact: true }).click();
    await last.waitFor(); await credentialDialog.getByRole('button', { name: zh ? 'desktop-fixture 的操作' : 'Actions for desktop-fixture' }).click();
    await credentialDialog.getByRole('menuitem', { name: zh ? '删除凭据' : 'Delete credential' }).click({ delay: 150 });
    await credentialDialog.getByRole('button', { name: zh ? '删除凭据' : 'Delete credential', exact: true }).click();
    await credentialDialog.getByText('desktop-0', { exact: true }).waitFor(); assert.equal(await credentialDialog.getByRole('listitem').count(), 5);
    assert.deepEqual(await shell.boundingBox(), bounds);
    assert.equal(await page.locator('.quick-input-widget:visible').count(), 0);
    await page.keyboard.press('Escape'); await credentialDialog.waitFor({ state: 'detached' });
    assert.equal(await credentialButton.evaluate(button => button === document.activeElement), true);
    await page.evaluate(() => { window.useDesktopCredentials = false; window.useWebCredentials = true; });
    await credentialButton.click();
    const alias = 'fixture-credential-' + 'long-'.repeat(8);
    await credentialDialog.getByRole('button', { name: zh ? '添加凭据' : 'Add credential' }).click();
    assert.deepEqual(await shell.boundingBox(), bounds, 'failure → retry → credential form keeps exactly the same frame');
    assert.equal(await shell.locator('dialog').count(), 0);
    await credentialDialog.getByLabel(zh ? '别名' : 'Alias').fill(alias);
    await credentialDialog.getByLabel(zh ? '类型' : 'Type').selectOption('structured');
    const secret = credentialDialog.locator('input[type=password]');
    await secret.fill('x');
    const reveal = credentialDialog.getByRole('button', { name: zh ? '显示凭据值' : 'Show credential value' });
    await reveal.click(); assert.equal(await credentialDialog.getByLabel(zh ? '凭据值' : 'Credential value', { exact: true }).inputValue(), 'x');
    assert.equal(await secret.count(), 0); await reveal.click();
    await saveCredential.click();
    await credentialDialog.getByText(alias, { exact: true }).waitFor();
    assert.equal(await page.evaluate(alias => window.readFixtureCredential(alias), alias), 'x');
    await credentialDialog.getByRole('heading', { name: zh ? '已保存的凭据' : 'Saved credentials' }).waitFor();
    await page.setViewportSize({ width: 410, height: 840 });
    assert.equal(await credentialDialog.locator('.studio-credentials-content').evaluate(panel => panel.scrollWidth <= panel.clientWidth + 1), true);
    const row = credentialDialog.getByRole('listitem').filter({ hasText: alias });
    assert.equal(await row.evaluate(item => {
      const alias = item.querySelector('strong').getBoundingClientRect(), type = item.querySelector('small').getBoundingClientRect();
      return type.top >= alias.bottom && Math.abs(type.left - alias.left) < 2 && alias.left - item.getBoundingClientRect().left < 20;
    }), true, 'aliases and types stack and align to the start inside the real launchpad styles');
    await row.click({ button: 'right' });
    await credentialDialog.getByRole('menuitem', { name: zh ? '编辑凭据' : 'Edit credential' }).click({ delay: 150 });
    await credentialDialog.getByRole('heading', { name: zh ? '编辑凭据' : 'Edit credential' }).waitFor();
    assert.equal(await secret.inputValue(), '');
    const replacement = '{"accessKeyId" : " fixture-id", "AccessKeySecret" : "fixture-secret"}';
    await secret.fill(replacement);
    await saveCredential.click();
    await row.waitFor();
    assert.equal(await page.evaluate(alias => window.readFixtureCredential(alias), alias), replacement);
    assert.doesNotMatch(await credentialDialog.innerText(), /fixture-secret|fixture-id/);
    await row.getByRole('button').first().press('Shift+F10');
    await credentialDialog.getByRole('menuitem', { name: zh ? '删除凭据' : 'Delete credential' }).click({ delay: 150 });
    await credentialDialog.getByRole('button', { name: zh ? '删除凭据' : 'Delete credential', exact: true }).click();
    await credentialDialog.getByText(zh ? '暂无已保存的凭据。' : 'No saved credentials.', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.credentialActions), [
      ['set', 1], ['set', replacement.length], ['delete'],
    ]);
    await page.keyboard.press('Escape');
    await credentialDialog.waitFor({ state: 'detached' });
    assert.equal(await credentialButton.evaluate(button => button === document.activeElement), true);
    assert.equal(await details.getByRole('heading', { name: 'Project Assistant' }).isVisible(), true);

    const settingsButton = management.getByRole('button', { name: zh ? '变量与绑定' : 'Variables and bindings', exact: true });
    await page.evaluate(() => { window.deferManagement = true; });
    await settingsButton.click();
    const loadingBounds = await shell.boundingBox();
    await page.waitForFunction(() => typeof window.releaseManagement === 'function');
    await page.evaluate(() => { window.releaseManagement(); window.deferManagement = false; });
    const settings = page.frameLocator('.lp-bot-modal iframe').locator('.bot-settings-dialog[open]');
    await settings.getByText('report.columns', { exact: true }).waitFor();
    assert.deepEqual(await shell.boundingBox(), loadingBounds, 'data panel must not resize or recenter when ready');
    assert.equal(await settings.evaluate(d => d.matches(':modal')), false, 'the host is the single management modal');
    await settings.getByRole('button', { name: zh ? '添加变量' : 'Add variable' }).click();
    await settings.getByRole('heading', { name: zh ? '添加变量' : 'Add variable' }).waitFor();
    assert.equal(await settings.getByText('report.columns', { exact: true }).isVisible(), false);
    await settings.getByRole('button', { name: zh ? '取消' : 'Cancel', exact: true }).click();
    await settings.getByText('report.columns', { exact: true }).click({ button: 'right' });
    await settings.getByRole('menuitem', { name: zh ? '编辑' : 'Edit' }).click();
    await settings.getByRole('heading', { name: zh ? '编辑变量' : 'Edit variable' }).waitFor();
    await settings.getByRole('button', { name: zh ? '返回列表' : 'Back to list' }).click();
    await shell.getByRole('button', { name: zh ? '关闭' : 'Close', exact: true }).click();
    await page.locator('.lp-bot-modal').waitFor({ state: 'detached' });
    assert.equal(await settingsButton.evaluate(button => button === document.activeElement), true);

    const artifactButton = management.getByRole('button', { name: zh ? '产物库' : 'Artifact library', exact: true });
    await artifactButton.click();
    const botPanel = page.frameLocator('.lp-bot-modal iframe');
    const artifacts = botPanel.locator('.bot-artifact-library[open]');
    await artifacts.getByText('Summary', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.managementTarget), ['artifacts', 'file:///Assistant', 'main']);
    await artifacts.locator('.bot-artifact-row').click({ button: 'right' });
    await artifacts.getByRole('menuitem', { name: zh ? '移除交付件' : 'Remove delivery', exact: true }).click();
    const confirm = botPanel.locator('.action-dialog[open]');
    await confirm.waitFor();
    await page.keyboard.press('Escape');
    await confirm.waitFor({ state: 'detached' });
    assert.equal(await artifacts.evaluate(dialog => dialog.open), true);
    assert.equal(await page.locator('#fixture-project-details').evaluate(dialog => dialog.open), true);
    await page.keyboard.press('Escape');
    await page.locator('.lp-bot-modal').waitFor({ state: 'detached' });
    assert.equal(await artifactButton.evaluate(button => button === document.activeElement), true);

    const memoryButton = management.getByRole('button', { name: zh ? '记忆管理' : 'Memory management', exact: true });
    await memoryButton.click();
    const memory = botPanel.locator('.bot-memory-dialog[open]');
    await memory.getByRole('button', { name: zh ? '新建记忆' : 'New memory', exact: true }).waitFor();
    await memory.getByRole('button', { name: zh ? '新建记忆' : 'New memory', exact: true }).click();
    await memory.getByRole('heading', { name: zh ? '新建记忆' : 'New memory', exact: true }).waitFor();
    assert.equal(await memory.locator('.bot-memory-filters').isVisible(), false);
    assert.equal(await memory.evaluate(dialog => {
      const box = dialog.getBoundingClientRect(), footer = dialog.querySelector('.bot-editor-footer').getBoundingClientRect();
      return dialog.scrollWidth <= dialog.clientWidth + 1 && footer.bottom <= box.bottom + 1 && footer.top >= box.top;
    }), true, 'save and cancel remain visible in the editor at 410px');
    await memory.getByRole('button', { name: zh ? '取消' : 'Cancel', exact: true }).click();
    await memory.getByRole('button', { name: zh ? '新建记忆' : 'New memory', exact: true }).waitFor();
    await shell.getByRole('button', { name: zh ? '关闭' : 'Close', exact: true }).click();
    await page.locator('.lp-bot-modal').waitFor({ state: 'detached' });
    assert.equal(await memoryButton.evaluate(button => button === document.activeElement), true);

    await page.evaluate(() => window.showManagedActions());
    const actions = management.locator('.lp-detail-group-actions');
    await actions.locator('[data-detail-action=import]').waitFor();
    await page.evaluate(() => document.fonts.ready);
    assert.equal(await actions.count(), 1);
    assert.deepEqual(await actions.getByRole('button').allTextContents(), zh
      ? ['产物库', '记忆管理', '变量与绑定', '凭据管理', '分身档案…', '复制分身…', '导出模板…', '导入模板…']
      : ['Artifact library', 'Memory management', 'Variables and bindings', 'Credential management', 'Profile…', 'Clone…', 'Export template…', 'Import template…']);
    for (const width of [1440, 850, 410]) {
      await page.setViewportSize({ width, height: 840 });
      const layout = await management.evaluate(group => {
        const heading = group.querySelector('h2').getBoundingClientRect();
        const toolbar = group.querySelector('.lp-detail-group-actions');
        const controls = toolbar.getBoundingClientRect();
        const value = group.closest('article').querySelector('.lp-detail-facts dd').getBoundingClientRect();
        const buttons = [...toolbar.querySelectorAll('button')].map(button => button.getBoundingClientRect());
        const gap = parseFloat(getComputedStyle(toolbar).columnGap);
        const rows = new Map();
        const fits = buttons.every(rect => {
          if (!rows.has(rect.top)) rows.set(rect.top, rect.left);
          return rect.left >= controls.left - 1 && rect.right <= controls.right + 1;
        });
        const fitsOneRow = buttons.reduce((width, rect) => width + rect.width, (buttons.length - 1) * gap) <= controls.width;
        return { fits, rows: rows.size, leftAligned: [...rows.values()].every(left => Math.abs(left - controls.left) < 1),
          fitsOneRow, followsHeading: heading.bottom <= controls.top, alignsWithFacts: Math.abs(value.left - controls.left) < 1, sameTop: Math.abs(heading.top - controls.top) < 1 };
      });
      assert.ok(layout.fits && layout.leftAligned, JSON.stringify({ width, layout }));
      if (width === 410) assert.ok(layout.followsHeading && layout.rows > 1, JSON.stringify({ width, layout }));
      else assert.ok(layout.alignsWithFacts && layout.sameTop, JSON.stringify({ width, layout }));
      assert.equal(layout.rows === 1, layout.fitsOneRow, JSON.stringify({ width, layout }));
      if (process.env.STUDIO_USAGE_SCREENSHOTS) await details.screenshot({ path: `${process.env.STUDIO_USAGE_SCREENSHOTS}/detail-actions-${language}-${width}.png` });
    }
    assert.deepEqual(errors, []);
    await page.close();
    console.log(`Project usage and credential management UI passed (${language}, ${light ? 'light' : 'dark'}, wide and 410px)`);
  }
} finally { await browser.close(); }
