import { writeProjectFixture } from '../../scripts/test-project-fixture.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import * as XLSX from 'xlsx';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import { ROOT, assertRuntime, assertUpstream, exists } from '../scripts/distribution.mjs';
import { serveLocalWebviewAssets } from './local-webview-assets.mjs';
import { generatedAvatarUrl } from '../../shared/avatar-fallback/index.ts';

await assertRuntime();
const upstream = await assertUpstream();
const titlebarOnly = process.env.STEAMHARNESS_UI_FOCUS === 'titlebar';
const toolsToggleOnly = process.env.STEAMHARNESS_UI_FOCUS === 'tools-toggle';
const steamChromeOnly = process.env.STEAMHARNESS_UI_FOCUS === 'steam-chrome';
const sidebarTabsOnly = process.env.STEAMHARNESS_UI_FOCUS === 'sidebar-tabs';
const steamTabsOnly = process.env.STEAMHARNESS_UI_FOCUS === 'steam-tabs';
const folderOnly = process.env.STEAMHARNESS_UI_FOCUS === 'folder';
const attachmentPreviewOnly = process.argv.includes('--attachment-preview');
const projectDependencyLink = process.platform === 'win32' ? 'junction' : 'dir';
const windows = process.platform === 'win32';
const setTerminalProbe = value => windows ? `$env:STEAMHARNESS_MODE_TEST = '${value}'` : `export STEAMHARNESS_MODE_TEST='${value}'`;
const writeTerminalProbe = filename => {
  if (windows) { return `[IO.File]::WriteAllText('${filename.replaceAll("'", "''")}', $env:STEAMHARNESS_MODE_TEST)`; }
  return `printf '%s' "$STEAMHARNESS_MODE_TEST" > '${filename.replaceAll("'", "'\\''")}'`;
};
const sourceRoot = path.resolve(process.env.STUDIO_STEAMHARNESS_SOURCE ?? path.join(ROOT, '..'));
const proof = path.resolve(ROOT, process.env.STEAMHARNESS_UI_PROOF ?? '.studio/studio-mode-ui');
await mkdir(proof, { recursive: true });
const checks = [], errors = [];
const check = message => { checks.push(message); console.log(`[OK] ${message}`); };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function useCachedLanguagePack(directory, language) {
  if (language === 'en' || !process.env.STEAMHARNESS_UI_LANGUAGE_PACK) { return; }
  const location = await realpath(process.env.STEAMHARNESS_UI_LANGUAGE_PACK);
  const contents = await readFile(path.join(location, 'package.json'), 'utf8');
  const manifest = JSON.parse(contents);
  const localization = manifest.contributes?.localizations?.find(entry => entry.languageId === language);
  assert.ok(localization, `The cached language pack does not support ${language}`);
  // Seed only this isolated server's normal language-pack cache, using real translations.
  const data = path.join(directory, 'server/data');
  await mkdir(data, { recursive: true });
  await writeFile(path.join(data, 'languagepacks.json'), JSON.stringify({ [language]: {
    hash: createHash('sha256').update(contents).digest('hex'), label: localization.localizedLanguageName,
    extensions: [{ extensionIdentifier: { id: `${manifest.publisher}.${manifest.name}` }, version: manifest.version }],
    translations: Object.fromEntries(localization.translations.map(entry => [entry.id, path.resolve(location, entry.path)])),
  } }));
  if (titlebarOnly || sidebarTabsOnly || steamTabsOnly || process.env.STEAMHARNESS_UI_FOCUS === 'project-window') {
    const main = localization.translations.find(entry => entry.id === 'vscode');
    const pack = JSON.parse(await readFile(path.resolve(location, main.path), 'utf8'));
    return Object.fromEntries(Object.entries(pack.contents).flatMap(([moduleId, translations]) =>
      Object.entries(translations).map(([key, value]) => [`${moduleId}#${key}`, value])));
  }
}
async function until(read, accept, message, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await read(); if (accept(value)) { return value; } await pause(100); }
  throw new Error(message);
}

async function dragToolsDivider(page, width) {
  const bounds = await page.locator('.part.auxiliarybar').boundingBox();
  const sashes = page.locator('.monaco-workbench > .monaco-grid-view .monaco-sash.vertical');
  const index = await sashes.evaluateAll((elements, bounds) => elements.findIndex(element => {
    const rect = element.getBoundingClientRect();
    return !element.classList.contains('disabled') && rect.height > bounds.height / 2 && Math.abs(rect.x + rect.width / 2 - bounds.x) < 4;
  }), bounds);
  assert.ok(index >= 0, 'The outer tools divider must be draggable');
  const sash = await sashes.nth(index).boundingBox();
  await page.mouse.move(sash.x + sash.width / 2, sash.y + sash.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width - width, sash.y + sash.height / 2, { steps: 12 });
  await page.mouse.up();
}

for (const language of process.env.STEAMHARNESS_UI_LANGUAGES?.split(',') ?? ['en', 'zh-cn']) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'studio-mode-ui-')));
  const folder = path.join(directory, 'workspace'), extension = path.join(directory, 'extensions/mode-test'), home = path.join(directory, 'home');
  const readyFile = path.join(directory, 'ready.json'), token = randomBytes(24).toString('hex');
  let child, browser, page, model, log = '';
  const consoleMessages = [];
  try {
    await mkdir(folder); await mkdir(home); await mkdir(extension, { recursive: true }); await mkdir(path.join(folder, '.vscode'));
    await writeFile(path.join(folder, '.vscode/settings.json'), JSON.stringify({ 'editor.editContext': false,
      'window.autoDetectColorScheme': false, 'workbench.startupEditor': 'none', 'files.autoSave': 'off', 'git.enabled': false,
      ...(folderOnly ? { 'files.enableTrash': false, 'explorer.confirmDragAndDrop': false } : {}),
      ...(windows ? { 'terminal.integrated.defaultProfile.windows': 'PowerShell' } : {}),
      ...(titlebarOnly ? { 'workbench.notifications.position': 'top-right', 'workbench.notifications.showInTitleBar': true, 'workbench.layoutControl.type': 'both' } : {}) }));
    await writeProjectFixture(path.join(extension, 'package.json'), JSON.stringify({ name: 'mode-test', publisher: 'studio-test', version: '0.0.1',
      engines: { vscode: '^1.140.0' }, main: './extension.cjs', extensionKind: ['workspace'], activationEvents: ['onStartupFinished'] }));
    await build({ entryPoints: [path.join(ROOT, 'tests/start-page-ui-extension.mjs')], bundle: true, platform: 'node', format: 'cjs', external: ['vscode'], outfile: path.join(extension, 'extension.cjs') });
    let workstation;
    if (attachmentPreviewOnly || process.env.STEAMHARNESS_UI_FOCUS === 'new-tool-content') {
      workstation = path.join(directory, 'extensions/studio-workstation');
      await mkdir(workstation);
      for (const name of ['package.json', 'package.nls.json', 'package.nls.zh-cn.json', 'l10n', 'dist']) {
        await cp(path.join(ROOT, 'extensions/studio-workstation', name), path.join(workstation, name), { recursive: true });
      }
      // VS Code gives a built-in copy precedence when versions are equal.
      const metadata = JSON.parse(await readFile(path.join(workstation, 'package.json'), 'utf8'));
      const version = metadata.version.split('.'); version[2] = String(Number(version[2]) + 1); metadata.version = version.join('.');
      await writeProjectFixture(path.join(workstation, 'package.json'), JSON.stringify(metadata));
      if (!attachmentPreviewOnly) {
        // The Assistant tab lifecycle test needs a deterministic executor.
        const template = path.join(workstation, 'dist/developer-assistant');
        await rm(template, { recursive: true, force: true }); await mkdir(template);
        await writeProjectFixture(path.join(template, 'package.json'), JSON.stringify({ id: 'a3aca697-b086-459b-84e4-d357ad2d9fb2', name: 'Offline Assistant', type: 'module',
          version: "0.1.0", defaultEntry:'main',entries:[{entryId:'main',type:'bot',name:'Assistant',root:'.',entry:'index.ts'}] }));
        await copyFile(path.join(ROOT, 'tests/fixtures/assistant-new-tab/index.ts'), path.join(template, 'index.ts'));
      }
    }
    const sourceMessages = await useCachedLanguagePack(directory, language);
    child = spawn(process.execPath, [path.join(upstream.directory, 'scripts/code-server.js'), '--host', '127.0.0.1', '--port', '0',
      '--connection-token', token, '--server-data-dir', path.join(directory, 'server'), '--extensions-dir', path.join(directory, 'extensions'),
      '--builtin-extensions-dir', path.join(upstream.directory, 'extensions'), '--disable-workspace-trust', '--force-disable-user-env',
      '--telemetry-level', 'off', '--default-folder', folder], { cwd: upstream.directory, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env,
      HOME: home, USERPROFILE: home, STEAMHARNESS_DESKTOP_CONFIG_DIR: path.join(directory, 'desktop'),
      NODE_ENV: 'development', VSCODE_DEV: '1', STUDIO_STEAMHARNESS_SOURCE: sourceRoot,
      STEAMHARNESS_CLI_AUTH_DIR: path.join(directory, 'auth'), STEAMHARNESS_SERVER_URL: '', STEAMHARNESS_SERVER_ADMIN_KEY: '',
      STUDIO_START_TEST_READY: readyFile, STUDIO_START_TEST_TOKEN: token,
      VSCODE_SKIP_BUILTIN_EXTENSIONS: 'vscode.vscode-api-tests,GitHub.copilot,GitHub.copilot-chat' } });
    for (const stream of [child.stdout, child.stderr]) { stream.on('data', chunk => { log += chunk.toString().replaceAll(token, '[redacted]'); }); }
    const address = await until(() => log, value => /Web UI available at http:\/\/[^:/\s]+:(\d+)/.test(value) || /Extension host agent listening on (\d+)/.test(value), 'Studio server startup timed out');
    const port = /Web UI available at http:\/\/[^:/\s]+:(\d+)/.exec(address)?.[1] ?? /Extension host agent listening on (\d+)/.exec(address)?.[1];
    const executablePath = process.env.STEAMHARNESS_UI_BROWSER_PATH;
    browser = await chromium.launch({ ...(executablePath ? { executablePath } : { channel: process.env.STEAMHARNESS_UI_BROWSER ?? 'chrome' }),
      headless: true, args: ['--disable-features=LocalNetworkAccessChecks'] });
    const context = await browser.newContext({ viewport: { width: toolsToggleOnly ? 800 : 1440, height: 960 }, deviceScaleFactor: steamTabsOnly ? 2 : 1, locale: language === 'en' ? 'en-US' : 'zh-CN' });
    if (folderOnly) {
      await context.addInitScript(() => {
        let items = [], text = '';
        Object.defineProperty(navigator, 'clipboard', { value: {
          async write(value) { items = value; text = ''; }, async read() { return items; },
          async writeText(value) { text = value; items = []; }, async readText() { return text; },
        } });
      });
    }
    await context.addCookies([{ name: 'vscode.nls.locale', value: language, domain: '127.0.0.1', path: '/' }]);
    await context.addInitScript(({ language, messages }) => {
      globalThis._VSCODE_NLS_LANGUAGE = language;
      if (messages) { globalThis._VSCODE_NLS_MESSAGES = messages; }
    }, { language, messages: sourceMessages });
    if (titlebarOnly) {
      // Detect fullscreen during bootstrap, before the workbench registers its listeners.
      await context.addInitScript(() => Object.defineProperty(screen, 'height', { get: () => window.innerHeight }));
    }
    await serveLocalWebviewAssets(context, upstream);
    await context.route(/https:\/\/[^/]+\.vscode-resource\.vscode-cdn\.net\/.*\/extensions\/simple-browser\/media\//, async route => {
      const relative = decodeURIComponent(new URL(route.request().url()).pathname.split('/extensions/simple-browser/media/')[1]);
      const assets = path.join(upstream.directory, 'extensions/simple-browser/media'), filename = path.resolve(assets, relative);
      assert.ok(filename.startsWith(assets + path.sep));
      await route.fulfill({ path: filename, headers: { 'Access-Control-Allow-Origin': '*' } });
    });
    page = await context.newPage();
    page.on('dialog', dialog => dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss());
    page.on('pageerror', error => errors.push(`${language}: ${error.message}`));
    page.on('console', message => { if (message.type() === 'error') { consoleMessages.push(message.text()); } });
    page.on('requestfailed', request => { consoleMessages.push(`${request.failure()?.errorText}: ${request.url()}`); });
    await page.goto(`http://127.0.0.1:${port}/?tkn=${token}`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    const readReady = async () => await exists(readyFile) ? JSON.parse(await readFile(readyFile, 'utf8')) : {};
    let bridge = await until(readReady, value => value.port || value.error, 'Studio extension startup timed out', 120_000);
    assert.equal(bridge.error, undefined, bridge.error);
    const call = async input => {
      const response = await fetch(`http://127.0.0.1:${bridge.port}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(input), signal: AbortSignal.timeout(90_000) });
      const body = await response.json(); assert.equal(response.status, 200, body.error); return body.result;
    };
    const command = (command, ...args) => call({ action: 'command', command, args });
    assert.equal((await call({ action: 'state' })).language, language);
    if (workstation) { assert.equal((await call({ action: 'state' })).extensionPath, workstation); }
    const steam = page.locator('.studio-mode-toggle');
    const ide = page.locator('.studio-mode-ide');
    await steam.waitFor(); await until(() => steam.isEnabled(), Boolean, 'Folder mode unavailable');
    assert.equal(await steam.getAttribute('aria-pressed'), 'false');
    check(`${language}: ordinary folders start in IDE with Steam available`);

    if (folderOnly || !process.env.STEAMHARNESS_UI_FOCUS && !attachmentPreviewOnly) {
      const docs = path.join(folder, 'Design 资料');
      await mkdir(docs); await mkdir(path.join(docs, 'Drafts'));
      await writeFile(path.join(docs, 'notes 2.txt'), 'First draft');
      await writeFile(path.join(docs, 'notes 10.txt'), 'Revised draft with more text');
      await writeFile(path.join(docs, '.hidden'), '');
      const workbook = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['Folder preview']]), 'Design');
      await writeFile(path.join(docs, 'Budget.xlsx'), XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }));
      const folderView = page.locator('.studio-folder:visible');
      const item = name => folderView.locator('.sf-item').filter({ has: page.getByText(name, { exact: true }) });
      const input = folderView.locator('input');
      const tabs = page.locator('.studio-steam-editors[data-tool=editor]:visible .tab');
      await steam.click(); await item('Design 资料').waitFor();
      assert.equal(await input.getAttribute('placeholder'), language === 'en' ? 'Filter this folder' : '筛选当前文件夹');
      assert.equal(await page.locator('.studio-steam-toggle-tools').getAttribute('aria-expanded'), 'false');
      await item('Design 资料').dblclick(); await item('.hidden').waitFor();
      assert.deepEqual(await folderView.locator('.sf-label').allTextContents(), ['Drafts', '.hidden', 'Budget.xlsx', 'notes 2.txt', 'notes 10.txt']);
      await folderView.locator('.sf-showDotFiles').click(); assert.equal(await item('.hidden').count(), 0);
      await input.fill('NOTES'); assert.equal(await folderView.locator('.sf-item').count(), 2); await input.fill('');
      await folderView.locator('button.sf-size').click();
      await item('notes 2.txt').locator('.sf-size').getByText(/11\s*B/).waitFor();
      await folderView.locator('button.sf-name').click();
      await item('notes 2.txt').click();
      await page.screenshot({ path: path.join(proof, `${language}-folder-list.png`) });
      if (folderOnly) {
        const ctrl = await page.evaluate(() => navigator.platform.includes('Mac')) ? 'Meta' : 'Control';
        const menu = page.locator('.monaco-menu:visible');
        const label = (en, zh) => language === 'en' ? en : zh;
        const choose = async (en, zh) => {
          const action = menu.getByText(label(en, zh), { exact: true });
          await action.hover({ timeout: 4000 });
          await action.click({ delay: 150 });
          await menu.waitFor({ state: 'hidden' });
        };
        const blankMenu = () => folderView.locator('.sf-viewport').click({ button: 'right', position: { x: 42, y: 300 } });
        const nameInput = page.locator('.quick-input-widget:visible input').first();
        const submitName = async value => {
          await nameInput.fill(value, { timeout: 5000 });
          await nameInput.press('Enter');
          await nameInput.waitFor({ state: 'hidden', timeout: 5000 });
        };
        const press = async key => {
          await folderView.locator('.sf-viewport').focus();
          await page.keyboard.press(key);
        };
        await item('notes 2.txt').click({ button: 'right' });
        await menu.waitFor({ timeout: 5000 });
        await page.screenshot({ path: path.join(proof, `${language}-folder-file-actions.png`), animations: 'disabled' });
        for (const [en, zh] of [['Cut','剪切'],['Paste','粘贴'],['Rename','重命名'],['Delete','删除'],['Open With…','打开方式…'],['Copy Relative Path','复制相对路径']]) {
          assert.equal(await menu.getByText(label(en,zh),{exact:true}).count(),1,en);
        }
        await choose('Copy', '复制');
        await blankMenu();
        await choose('Paste', '粘贴');
        await item('notes 2 copy.txt').waitFor({ timeout: 6000 });
        assert.equal(await readFile(path.join(docs,'notes 2 copy.txt'),'utf8'),'First draft');
        assert.equal(await readFile(path.join(docs,'notes 2.txt'),'utf8'),'First draft');
        await item('notes 2 copy.txt').click();
        await press('F2');
        await submitName('Renamed.txt');
        await item('Renamed.txt').waitFor({ timeout: 5000 });
        await press(ctrl + '+x');
        await folderView.locator('.sf-cut').waitFor({ timeout: 5000 });
        await item('Drafts').click({button:'right'});
        await page.screenshot({path:path.join(proof,`${language}-folder-directory-actions.png`), animations:'disabled'});
        await choose('Paste','粘贴');
        await item('Renamed.txt').waitFor({state:'detached', timeout: 5000});
        assert.equal(await readFile(path.join(docs,'Drafts','Renamed.txt'),'utf8'),'First draft');
        await blankMenu();
        await choose('New Folder', '新建文件夹');
        await submitName('Temporary');
        await item('Temporary').waitFor({timeout:5000});
        await blankMenu();
        await choose('New File','新建文件');
        await submitName('test.txt');
        await item('test.txt').waitFor({timeout:5000});
        await item('test.txt').click();
        await press(ctrl + '+x');
        await folderView.locator('.sf-cut').waitFor({timeout:5000});
        await press('Escape');
        await press(ctrl + '+v');
        await item('test copy.txt').waitFor({timeout:5000});
        assert.ok(await exists(path.join(docs,'test.txt')), 'cancelling a cut preserves the source');
        await item('test copy.txt').click();
        await press('F2');
        await nameInput.fill('notes 10.txt');
        await nameInput.press('Enter');
        await page.getByText(label('An item with this name already exists.', '同名文件或文件夹已存在。'), {exact:true}).first().waitFor({timeout:5000});
        await page.keyboard.press('Escape');
        await nameInput.waitFor({state:'hidden'});
        assert.equal(await readFile(path.join(docs,'notes 10.txt'),'utf8'),'Revised draft with more text');
        await item('test copy.txt').click();
        await press(ctrl + '+c');
        await item('Temporary').click();
        // Change selection before the resource-clipboard fallback runs.
        await folderView.locator('.sf-viewport').evaluate(view=>{
          view.dispatchEvent(new KeyboardEvent('keydown',{key:'v',ctrlKey:true,metaKey:true,bubbles:true,cancelable:true}));
          view.querySelector('.sf-item').click();
        });
        await until(()=>exists(path.join(docs,'Temporary','test copy.txt')),Boolean,'Paste lost its original target',5000);
        await rm(path.join(docs,'Temporary','test copy.txt'));
        await rm(path.join(docs,'test copy.txt'));
        await item('notes 2.txt').click();
        await item('notes 10.txt').click({modifiers:[ctrl]});
        assert.equal(await folderView.locator('.sf-item[aria-selected=true]').count(),2);
        await press(ctrl + '+c');
        await item('Temporary').dblclick();
        await folderView.locator('.sf-message:visible').waitFor({timeout:5000});
        await press(ctrl + '+v');
        await item('notes 10.txt').waitFor({timeout:5000});
        assert.equal(await readFile(path.join(docs,'Temporary','notes 2.txt'),'utf8'),'First draft');
        assert.equal(await readFile(path.join(docs,'Temporary','notes 10.txt'),'utf8'),'Revised draft with more text');
        await press(ctrl + '+a');
        assert.equal(await folderView.locator('.sf-item[aria-selected=true]').count(),2);
        await press('Delete');
        await page.locator('.monaco-dialog-box:visible').waitFor({timeout:5000});
        await page.keyboard.press('Escape');
        await page.locator('.monaco-dialog-box:visible').waitFor({state:'hidden'});
        assert.equal((await readdir(path.join(docs,'Temporary'))).length,2);
        await folderView.locator('.sf-up').click();
        await item('Temporary').waitFor();
        await item('Temporary').click();
        await press(ctrl + '+d');
        await item('Temporary copy').waitFor({timeout:5000});
        assert.equal(await readFile(path.join(docs,'Temporary copy','notes 2.txt'),'utf8'),'First draft');
        await press(ctrl + '+z');
        const confirm = page.locator('.monaco-dialog-box:visible');
        if (await confirm.isVisible() || await confirm.waitFor({timeout:1200}).then(()=>true,()=>false)) await page.keyboard.press('Enter');
        await item('Temporary copy').waitFor({state:'detached',timeout:5000});
        await press(ctrl + '+Shift+z');
        await item('Temporary copy').waitFor({timeout:5000});
        await item('Temporary copy').click();
        await press('Delete');
        await confirm.waitFor({timeout:5000});
        await page.keyboard.press('Enter');
        await item('Temporary copy').waitFor({state:'detached',timeout:5000});
        assert.ok(!await exists(path.join(docs,'Temporary copy')));
        await item('test.txt').dragTo(item('Temporary'));
        await item('test.txt').waitFor({state:'detached',timeout:5000});
        assert.equal(await readFile(path.join(docs,'Temporary','test.txt'),'utf8'),'');
        await item('Temporary').dblclick();
        await item('test.txt').waitFor();
        await press('Escape');
        await folderView.locator('.sf-viewport').evaluate(view=>{
          const clipboardData=new DataTransfer();
          clipboardData.items.add(new File(['external content'],'pasted.txt',{type:'text/plain'}));
          view.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData}));
        });
        await until(()=>exists(path.join(docs,'Temporary','pasted.txt')), Boolean, 'Browser clipboard file was not imported', 6000);
        assert.equal(await readFile(path.join(docs,'Temporary','pasted.txt'),'utf8'),'external content');
        await folderView.locator('.sf-up').click();
        await item('Temporary').waitFor();
        await rm(path.join(docs,'Temporary'), {recursive:true});
        await rm(path.join(docs,'Drafts','Renamed.txt'));
        await item('Temporary').waitFor({state:'detached'});
        check(`${language}: copy, cut, paste, duplicate, rename, create, multi-selection, undo, redo, deletion, drag and drop and clipboard upload`);
      }
      await folderView.locator('.sf-grid').click(); await item('Drafts').click(); await page.keyboard.press('Enter');
      await folderView.locator('.sf-message:visible').getByText(language === 'en' ? 'This folder is empty.' : '此文件夹为空。').waitFor();
      await folderView.locator('.sf-back').click(); await item('Drafts').waitFor();
      await folderView.locator('.sf-forward').click(); await folderView.locator('.sf-crumbs').getByText('Drafts').waitFor();
      await folderView.locator('.sf-up').click(); await item('Drafts').waitFor();
      await writeFile(path.join(docs, 'review.md'), 'Auto refresh'); await item('review.md').waitFor({ timeout: 8000 });
      await page.screenshot({ path: path.join(proof, `${language}-folder-grid.png`) });
      await item('notes 2.txt').dblclick(); await tabs.filter({ hasText: 'notes 2.txt' }).waitFor();
      await item('notes 2.txt').dblclick(); assert.equal(await tabs.filter({ hasText: 'notes 2.txt' }).count(), 1);
      await item('Budget.xlsx').dblclick(); await tabs.filter({ hasText: 'Budget.xlsx' }).waitFor();
      await until(async () => { for (const frame of page.frames()) { if (await frame.getByText('Folder preview', { exact: true }).first().isVisible().catch(() => false)) return true; } }, Boolean, 'Missing spreadsheet preview', 15000);
      await page.screenshot({ path: path.join(proof, `${language}-folder-preview.png`) });
      if (folderOnly) {
        const long = '2026-12-18-final-report-preview-sample.pdf';
        await writeFile(path.join(docs, long), ''); await item(long).waitFor();
        await folderView.locator('.sf-list').click();
        for (const width of [232, 220]) {
          await dragToolsDivider(page, 1440 - width);
          await until(async () => (await folderView.boundingBox()).width, actual => Math.abs(actual - width) < 2, `Expected folder width ${width}`, 3000);
          await folderView.locator('.sf-folderOptions').waitFor();
          assert.equal(await folderView.locator('button.sf-size').isVisible(), false);
          assert.equal(await folderView.locator('header > :visible').count(), 0);
          assert.ok((await input.boundingBox()).width >= 118);
          assert.ok(await item(long).locator('.sf-extension').evaluate(ext => ext.clientWidth === ext.scrollWidth && ext.getBoundingClientRect().right <= ext.closest('.sf-item').getBoundingClientRect().right));
          const layouts = await folderView.evaluate(view => {
            const workbench = view.closest('.monaco-workbench'), dock = workbench.querySelector('.studio-steam-window-chrome');
            const desktop = workbench.className, zoom = workbench.style.getPropertyValue('--zoom-factor');
            const checks = [];
            try {
              for (const scale of [0, 1, .8, 1.5]) {
                if (scale) {
                  workbench.classList.remove('web', 'fullscreen'); workbench.classList.add('mac');
                  workbench.style.setProperty('--zoom-factor', String(scale));
                }
                const controls = [...dock.querySelectorAll('.studio-project-menu, .studio-project-name, .studio-mode-ide, .studio-mode-toggle')]
                  .map(node => node.getBoundingClientRect()).filter(box => box.width && box.height);
                const available = view.getBoundingClientRect().right;
                checks.push({ scale, fits: controls.every((box, index) => box.left >= (index ? controls[index - 1].right : scale ? 70 / scale : 0) - 1 && box.right <= available),
                  switcher: [...dock.querySelectorAll('.studio-mode-switcher button')].every(button => button.getBoundingClientRect().width >= 24),
                  overflow: view.scrollWidth > view.clientWidth || dock.scrollWidth > dock.clientWidth });
              }
            } finally { workbench.className = desktop; workbench.style.setProperty('--zoom-factor', zoom); }
            return checks;
          });
          assert.ok(layouts.every(value => value.fits && value.switcher && !value.overflow), JSON.stringify(layouts));
          if (width === 232) {
            await page.mouse.move(610, 340);
            await page.screenshot({ path: path.join(proof, `${language}-folder-compact.png`), clip: { x: 0, y: 0, width: 670, height: 420 } });
          }
        }
        await folderView.locator('.sf-folderOptions').click();
        const menu = page.locator('.monaco-menu:visible');
        const iconView = menu.getByText(language === 'en' ? 'Icon View' : '图标视图', { exact: true });
        await iconView.hover();
        // Native menus ignore mouse-up for the first 100ms to avoid accidental activation.
        await iconView.click({ delay: 150 });
        await page.locator('.studio-folder.sf-icons').waitFor();
        await dragToolsDivider(page, 480); await folderView.locator('.sf-list').waitFor();
        assert.equal(await folderView.locator('button.sf-folderOptions').isVisible(), false);
        assert.equal(await folderView.locator('header strong').isVisible(), true);
        check(`${language}: a 220–232px pane keeps window controls separate, preserves extensions and restores expanded controls`);
        await page.locator('.studio-steam-tab[data-tab=editor] .studio-steam-tab-close').click();
        await until(async () => (await folderView.boundingBox()).width, width => width >= 1438, 'Closing the last tool must expand the folder');
        await item('notes 2.txt').dblclick();
        await tabs.filter({ hasText: 'notes 2.txt' }).locator('.tab-actions .action-label').click();
        await until(async () => (await folderView.boundingBox()).width, width => width >= 1438, 'Closing the last file must expand the folder');
        await item('Budget.xlsx').dblclick(); await tabs.filter({ hasText: 'Budget.xlsx' }).waitFor();
        check(`${language}: closing the final preview restores the full folder and opening another file reveals tools`);
        await call({ action: 'theme', theme: 'Default Dark Modern' });
        await page.locator('.monaco-workbench.vs-dark').first().waitFor();
        await page.setViewportSize({ width: 840, height: 620 });
        await folderView.locator('.sf-list').click();
        assert.equal(await folderView.evaluate(view => view.scrollWidth <= view.clientWidth), true);
        assert.equal(await folderView.locator('button.sf-type').isVisible(), false);
        assert.equal(await folderView.locator('.sf-columns').evaluate(header => [...header.children].every(column => column.getBoundingClientRect().bottom <= header.getBoundingClientRect().bottom)), true);
        await page.screenshot({ path: path.join(proof, `${language}-folder-narrow.png`) });
        await folderView.locator('.sf-grid').click();
        await page.setViewportSize({ width: 1440, height: 960 });
      }
      await command('studio.enterIdeMode'); await folderView.waitFor({ state: 'hidden' });
      await command('studio.enterSteamMode'); await item('notes 2.txt').waitFor();
      assert.equal(await folderView.locator('.sf-grid').getAttribute('aria-pressed'), 'true');
      assert.equal(await item('.hidden').count(), 0);
      if (folderOnly) {
        await rm(readyFile, { force: true });
        const reloaded = page.waitForEvent('domcontentloaded', { timeout: 60_000 });
        await call({ action: 'reload' }); await reloaded;
        bridge = await until(readReady, value => value.port || value.error, 'Reloaded test bridge did not start', 120_000);
        assert.equal(bridge.error, undefined); await item('Drafts').waitFor();
        assert.equal(await folderView.locator('.sf-grid').getAttribute('aria-pressed'), 'true');
        await Promise.all(Array.from({ length: 240 }, (_, i) => writeFile(path.join(docs, 'Drafts', `item-${i}.txt`), String(i))));
        await item('Drafts').dblclick(); await item('item-0.txt').waitFor();
        await item('item-0.txt').click(); await page.keyboard.press('End');
        await item('item-239.txt').waitFor(); assert.ok(await folderView.locator('.sf-item').count() < 200);
        await rm(path.join(docs, 'Drafts'), { recursive: true });
        await item('Design 资料').waitFor({ timeout: 10000 });
        check(`${language}: reload, virtualized keyboard navigation and recovery after directory deletion`);
      }
      await command('studio.enterIdeMode'); await command('workbench.action.closeAllEditors');
      await rm(docs, { recursive: true });
      check(`${language}: browser navigation, filters, natural ordering, refresh, right-side text and workbook, IDE round trip`);
    }

    if (language === 'en') {
      const geometry = await page.locator('.studio-steam-window-chrome').evaluate(dock => {
        const shell = document.createElement('div'); shell.className = 'monaco-workbench mac';
        shell.style.cssText = 'position:fixed;left:-10000px;top:0;width:800px;height:35px;';
        const left = dock.cloneNode(true);
        left.style.cssText = 'width:360px;height:152px;';
        shell.append(left);
        const slot = left.querySelector('.studio-project-caption');
        document.body.append(shell);
        const measurements = [];
        for (const zoom of [1, 1.5, .8]) {
          // Match Electron's zoomed content while its native window controls remain unscaled.
          shell.style.zoom = String(zoom); shell.style.setProperty('--zoom-factor', String(zoom));
          const rect = slot.getBoundingClientRect();
          measurements.push(rect.left - left.getBoundingClientRect().left);
        }
        shell.style.zoom = '1'; shell.classList.add('fullscreen');
        const fullscreen = slot.getBoundingClientRect().left - left.getBoundingClientRect().left;
        shell.remove(); return { measurements, fullscreen };
      });
      assert.ok(geometry.measurements.every(inset => inset >= 70), JSON.stringify(geometry));
      assert.ok(geometry.fullscreen < 16);
      check('macOS: mode controls clear native window buttons at different zoom levels and reclaim the space in fullscreen');
    }

    if (titlebarOnly) {
      const t = (en, zh) => sourceMessages ? zh : en;
      await call({ action: 'untitled', text: 'Auxiliary window title-bar probe.' });
      await page.locator('.monaco-workbench.fullscreen').waitFor();
      const titlebarPart = page.locator('.part.titlebar').first();
      const titlebar = titlebarPart.locator('.titlebar-container');
      const menu = page.locator('.context-view .monaco-menu:visible');
      const strip = await titlebar.locator('.studio-editor-strip-slot').boundingBox();
      await titlebar.click({ button: 'right', position: { x: strip.x + strip.width / 2, y: 5 } });
      await menu.getByText(t('Hide Custom Title Bar In Full Screen', '在全屏模式下隐藏自定义标题栏'), { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
      check(`${language}: fullscreen-specific commands are available immediately on a restored fullscreen workbench`);

      await command('setContext', 'studio.projectAvailable', true);
      await command('setContext', 'studio.projectReleaseAvailable', true);
      const adjacent = titlebar.locator('.center-adjacent-toolbar-container');
      await page.setViewportSize({ width: 800, height: 960 });
      await until(() => titlebar.getAttribute('class'), value => value?.includes('studio-narrow-titlebar'), 'Main title bar did not enter narrow mode');
      assert.equal(await page.locator('.studio-mode-toggle').isVisible(), true);
      assert.equal(await titlebar.locator('.titlebar-center').isVisible(), false);
      assert.equal(await adjacent.locator('.action-item:visible').count(), 0);
      const toolbar = titlebar.locator('.action-toolbar-container');
      const sidebar = page.locator('.part.auxiliarybar');
      const toggler = toolbar.locator('[role="button"][class*="codicon-auxiliarybar-right-"]');
      const sidebarWasVisible = await sidebar.isVisible();
      await toggler.click();
      await sidebar.waitFor({ state: sidebarWasVisible ? 'hidden' : 'visible' });
      await toggler.click();
      await sidebar.waitFor({ state: sidebarWasVisible ? 'visible' : 'hidden' });

      const notice = 'Compact title bar notification';
      await call({ action: 'notify', message: notice });
      await page.locator('.notifications-toasts').getByText(notice, { exact: true }).waitFor();
      await toolbar.locator('.codicon-toolbar-more').click();
      assert.equal(await menu.getByText(/Run \(Release Mode\)|运行（发行模式）/).count(), 0);
      await menu.getByText(t('Command Center', '命令中心'), { exact: true }).waitFor();
      await menu.getByText(t('Toggle Notifications', '切换通知'), { exact: true }).click();
      await page.locator('.notifications-center').getByText(notice, { exact: true }).waitFor();
      await command('notifications.hideList');
      await page.locator('.notifications-center').waitFor({ state: 'hidden' });
      await page.setViewportSize({ width: 1440, height: 960 });
      await until(() => titlebar.getAttribute('class'), value => !value?.includes('studio-narrow-titlebar'), 'Main title bar did not restore full mode');
      assert.equal(await adjacent.locator('.action-item:visible').count(), 0);
      check(`${language}: narrow fullscreen keeps the secondary side bar and More without duplicating Run in either layout`);

      const modeDock = page.locator('.studio-steam-window-chrome');
      const oldDisplay = await titlebarPart.evaluate(part => { const display = part.style.display; part.style.display = 'none'; return display; });
      try {
        await modeDock.waitFor({ state: 'hidden' });
        assert.equal(await modeDock.evaluate(element => element.hidden), true);
      } finally {
        await titlebarPart.evaluate((part, display) => part.style.display = display, oldDisplay);
      }
      await modeDock.waitFor();
      check(`${language}: the IDE switcher hides with its title bar anchor and returns when the anchor is restored`);

      const auxiliaryStyles = await page.evaluate(() => {
        const shell = document.createElement('div');
        shell.className = 'monaco-workbench';
        shell.style.cssText = 'position:fixed;left:-10000px;top:0;width:800px;height:52px';
        const titlebar = document.querySelector('.part.titlebar').cloneNode(true);
        shell.append(titlebar); document.body.append(shell);
        const container = shell.querySelector('.titlebar-container');
        container.classList.add('studio-narrow-titlebar', 'studio-auxiliary-titlebar', 'has-center');
        const toolbar = shell.querySelector('.action-toolbar-container .actions-container');
        toolbar.replaceChildren();
        toolbar.closest('.action-toolbar-container').classList.remove('has-no-actions');
        const pin = document.createElement('li'); pin.className = 'action-item icon'; pin.textContent = 'pin'; toolbar.append(pin);
        const updateToolbar = shell.querySelector('.update-toolbar-container');
        updateToolbar.classList.remove('has-no-actions', 'overflowing');
        updateToolbar.append(document.createElement('button'));
        const visible = selector => !!shell.querySelector(selector)?.checkVisibility();
        const result = {
          commandCenter: visible('.command-center-center'),
          navigation: visible('.command-center > .monaco-toolbar > .monaco-action-bar > .actions-container > .action-item:not(.command-center-center)'),
          run: visible('.center-adjacent-toolbar-container .action-item'),
          update: visible('.update-toolbar-container'),
          alwaysOnTop: visible('.action-toolbar-container .action-item'),
        };
        shell.remove(); return result;
      });
      assert.deepEqual(auxiliaryStyles, { commandCenter: true, navigation: false, run: false, update: true, alwaysOnTop: true });
      const manifest = JSON.parse(await readFile(path.join(ROOT, 'extensions/studio-workstation/package.json'), 'utf8'));
      assert.equal(manifest.contributes.menus['editor/title'].some(item => item.command === 'studio.openProject'), false);
      check(`${language}: auxiliary title bar retains command center and always-on-top without a Run button`);
      continue;
    }

    model = createServer(async (request, response) => {
      let body = ''; for await (const chunk of request) body += chunk;
      const input = JSON.parse(body).messages.findLast(message => message.role === 'user')?.content;
      const text = typeof input === 'string' ? input : (input ?? []).map(part => part.text ?? '').join(' ');
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [delta, finish_reason] of [[{ role: 'assistant', content: text }, null], [{}, 'stop']]) {
        response.write(`data: ${JSON.stringify({ id: 'mode-fixture', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      }
      response.end('data: [DONE]\n\n');
    });
    model.listen(0, '127.0.0.1'); await once(model, 'listening');
    const project = folderOnly ? path.join(folder, 'conversation') : folder;
    if (folderOnly) await mkdir(project);
    await mkdir(path.join(project, 'node_modules/@steamharness'), { recursive: true });
    await symlink(path.join(sourceRoot, 'core'), path.join(project, 'node_modules/steamharness'), projectDependencyLink);
    await symlink(path.join(sourceRoot, 'cli'), path.join(project, 'node_modules/@steamharness/cli'), projectDependencyLink);
    await writeFile(path.join(project, 'index.ts'), `import type { RuntimeApi } from 'steamharness/runtime-api';
declare const steamharness: RuntimeApi;
export const executor = steamharness.defineBot({ engine: 'agent', agent: { modelSource: 'project', model: 'mode-fixture', tools: [] } });
export default executor;`);
    const manifest = {
      ...JSON.parse(await readFile(path.join(ROOT, 'examples/bot/package.json'), 'utf8')),
      ...JSON.parse(await readFile(path.join(ROOT, 'examples/bot/steamharness.json'), 'utf8')),
    };
    manifest.entries[0].configuration = 'configuration.json';
    manifest.devDependencies = {
      steamharness: JSON.parse(await readFile(path.join(sourceRoot, 'core/package.json'), 'utf8')).version,
      '@steamharness/cli': JSON.parse(await readFile(path.join(sourceRoot, 'cli/package.json'), 'utf8')).version,
    };
    await writeProjectFixture(path.join(project, 'package.json'), JSON.stringify(manifest));
    const scrollFixtureFields = Array.from({ length: 17 }, (_, index) => ({ name: `field_${index}`, type: 'string',
      description: 'A project configuration field used to verify scrolling in a short window.', defaultValue: `Value ${index}` }));
    const configurationFields = [...scrollFixtureFields, { name: 'STEAMHARNESS_AGENT_MODELS', type: 'json', control: 'ai-models', secret: true,
      defaultValue: [{ id: 'mode-fixture', name: 'Local model', source: 'third-party', apiKind: 'openai-completions', model: 'mode-fixture',
        apiKey: 'mode-fixture-key', baseUrl: `http://127.0.0.1:${model.address().port}/v1` }] }];
    await writeFile(path.join(project, 'configuration.json'), JSON.stringify({ version: 1, fields: configurationFields }));
    await command('studio.refreshProjectView');
    if (folderOnly) {
      await steam.click(); await page.locator('.studio-folder .sf-label').getByText('conversation', { exact: true }).waitFor();
      assert.equal(await page.locator('.webview-overlay-content:visible').count(), 0);
      check(`${language}: a nested project does not take over the parent browser`);
      continue;
    }
    await until(() => steam.isEnabled(), Boolean, 'Project mode did not become available');
    const partState = () => page.evaluate(() => Object.fromEntries(['activitybar', 'sidebar', 'panel', 'auxiliarybar', 'titlebar', 'statusbar'].map(part => {
      const element = document.querySelector(`.part.${part}`), rect = element?.getBoundingClientRect();
      return [part, { visible: !!rect?.width && !!rect?.height && getComputedStyle(element).display !== 'none', width: rect?.width }];
    })));
    const projectFrame = () => until(async () => {
      for (const frame of page.frames()) {
        if (await frame.locator('#message').isVisible().catch(() => false)
          && await frame.locator('#app').getAttribute('data-project-uri').catch(() => undefined) === pathToFileURL(project).href) { return frame; }
      }
    }, Boolean, 'Project result frame did not open');
    const toggleTools = page.locator('.studio-steam-toggle-tools');
    if (steamTabsOnly) {
      const tabStyle = async row => row.evaluate(strip => {
        const tab = strip.querySelector('.tabs-container > .tab.active');
        const inactive = strip.querySelector('.tabs-container > .tab:not(.active)');
        const edge = getComputedStyle(tab.querySelector('.tab-connected-edge'));
        const label = getComputedStyle(tab.querySelector('.label-name'));
        const marker = tab.querySelector('.tab-border-bottom-container');
        const fill = getComputedStyle(tab.querySelector('.tab-fill'));
        return { height: tab.offsetHeight, radius: edge.borderTopRightRadius, edge: edge.display,
          background: fill.backgroundColor, strip: getComputedStyle(strip).backgroundColor,
          fontSize: label.fontSize, weight: label.fontWeight, marker: marker.offsetHeight,
          inactive: inactive && { background: getComputedStyle(inactive.querySelector('.tab-fill')).backgroundColor,
            gutter: inactive.offsetHeight - inactive.querySelector('.tab-fill').offsetHeight } };
      });
      const fileTabStyles = async (host, mode) => {
        for (const file of ['index.ts', 'configuration.json']) {
          await call({ action: 'file', path: path.join(project, file), preview: false, column: 1 });
        }
        const row = host.locator('.tabs-and-actions-container:visible').filter({ has: page.locator('.tab.active') }).first();
        await row.locator('.tab.active .label-name').getByText('configuration.json', { exact: true }).waitFor();
        const sample = async () => {
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          return tabStyle(row);
        };
        const leaveTabs = async () => {
          const rect = await row.boundingBox();
          await page.mouse.move(rect.x + rect.width - 10, rect.y + 5);
          await row.locator('.tab:is(:hover, .hovered)').waitFor({ state: 'detached', timeout: 3000 });
        };
        await leaveTabs();
        const result = { normal: await sample() };
        await row.screenshot({ path: path.join(proof, `${language}-${mode}-tabs.png`) });
        await row.locator('.tab:not(.active)').first().hover();
        result.hover = await sample();
        await leaveTabs();
        const configure = (key, value) => call({ action: 'configure', key, value });
        await configure('window.density.editorTabHeight', 'compact');
        await host.locator('.title.tabs.compact-height:visible').first().waitFor();
        result.compact = await sample();
        await configure('window.density.editorTabHeight', 'default');
        for (const option of ['wrapTabs', 'pinnedTabsOnSeparateRow']) {
          await configure(`workbench.editor.${option}`, true);
          result[option] = await sample();
          await configure(`workbench.editor.${option}`, false);
        }
        await call({ action: 'theme', theme: 'Default Dark Modern' });
        await page.locator('.monaco-workbench.vs-dark').first().waitFor();
        result.dark = await sample();
        await call({ action: 'theme', theme: 'Default Light Modern' });
        await page.locator('.monaco-workbench.vs').first().waitFor();
        return result;
      };
      await call({ action: 'theme', theme: 'Default Light Modern' });
      await page.locator('.monaco-workbench.vs').first().waitFor();
      await command('workbench.action.closeAllEditors');
      const ideStyles = await fileTabStyles(page.locator('.part.editor:not(.studio-steam-editors):visible'), 'ide');
      const reference = ideStyles.normal;
      assert.ok(parseFloat(reference.radius) > 0 && reference.inactive);
      await command('workbench.action.closeAllEditors');
      await steam.click();
      await page.locator('.studio-mode-switcher.steam[aria-busy=false]').waitFor();
      const tools = page.locator('.part.auxiliarybar');
      const steamStyles = await fileTabStyles(tools.locator('.studio-steam-editors[data-tool=editor]:visible'), 'steam');
      assert.deepEqual(steamStyles, ideStyles);
      await tools.locator('.studio-steam-tab[data-tab=editor] .studio-steam-tab-close').click();
      check(`${language}: IDE and Steam file tabs match during hover, density, grouping and theme changes`);
      const assistant = tools.locator('.studio-steam-tab[data-tab=assistant]');
      const trace = tools.locator('.studio-steam-tab[data-tab=trace]');
      const editors = tools.locator('.studio-steam-editors[data-tool=assistant]:visible');
      const tabs = editors.locator('.tabs-container > .tab');
      const add = editors.locator('.editor-actions .codicon-add');
      const openTool = tools.locator('.studio-steam-add-tab');
      await command('studio.internalOpenSteamTool', 'assistant');
      await openTool.click();
      const traceItem = page.locator('.monaco-menu:visible .action-item').filter({ hasText: /运行追踪|Run Trace/i });
      await traceItem.hover();
      // The native menu ignores mouse-up during its opening animation.
      await page.waitForTimeout(180);
      await traceItem.click();
      await trace.locator('[aria-selected=true]').waitFor();
      await assistant.locator('[role=tab]').click();
      await add.click();
      await tabs.nth(1).waitFor();
      await tabs.first().click();
      const checkRows = async name => {
        await page.mouse.move(300, 400);
        await page.evaluate(() => document.fonts.ready);
        const selected = tools.locator('.studio-steam-tab.active');
        const row = tools.locator('.studio-steam-editors:visible .tabs-and-actions-container');
        const addInstance = row.locator('.editor-actions .codicon-add');
        for (const button of [selected.locator('[role=tab]'), openTool, toggleTools, addInstance, row.locator('.codicon-split-horizontal')]) {
          await button.click({ trial: true, timeout: 5000 });
        }
        assert.ok(await selected.evaluate(node => parseFloat(getComputedStyle(node).borderRadius) > 0));
        const [top, child, first, second] = await Promise.all([selected, row, openTool, addInstance].map(node => node.boundingBox()));
        assert.ok(top.y + top.height < child.y);
        assert.ok(Math.abs(first.x + first.width / 2 - second.x - second.width / 2) < 2, JSON.stringify({ name, first, second }));
        await page.mouse.move(300, 400);
        const box = await tools.boundingBox();
        await page.screenshot({ path: path.join(proof, `${language}-${name}.png`), clip: { ...box, height: 148 } });
        const actual = await tabStyle(row);
        if (name === 'tools') assert.deepEqual(actual, reference);
        for (const key of ['height', 'radius', 'edge', 'fontSize', 'weight', 'marker']) assert.equal(actual[key], reference[key], `${name}: ${key}`);
        if (actual.inactive) assert.equal(actual.inactive.gutter, reference.inactive.gutter);
      };
      await checkRows('tools');
      await assistant.locator('[role=tab]').press('ArrowRight');
      await tools.locator('.studio-steam-editors[data-tool=trace]:visible .tab.active').waitFor();
      await checkRows('trace');
      await assistant.locator('[role=tab]').click();
      await editors.locator('.tabs-container > .tab.active:first-child').waitFor();
      await tabs.nth(1).click();
      await call({ action: 'theme', theme: 'Default Dark Modern' });
      await page.locator('.monaco-workbench.vs-dark').first().waitFor();
      await checkRows('dark');
      await page.setViewportSize({ width: 810, height: 640 });
      await until(partState, state => state.auxiliarybar.width === 280, 'Narrow tool layout did not settle');
      await checkRows('narrow');
      await tabs.nth(1).locator('.tab-actions .action-label').click();
      await until(() => tabs.count(), count => count === 1, 'Closing a session must leave its tool open');
      await assistant.locator('.studio-steam-tab-close').click();
      await trace.locator('[aria-selected=true]').waitFor();
      check(`${language}: Steam tool and instance tabs switch independently`);
      const hidden = () => until(partState, state => !state.auxiliarybar.visible, 'The final close must collapse tools', 5000);
      await trace.locator('.studio-steam-tab-close').click(); await hidden();
      assert.equal(await toggleTools.getAttribute('aria-expanded'), 'false');
      await toggleTools.click(); await tools.locator('.studio-steam-tools h2').waitFor({ timeout: 5000 });
      assert.equal(await tools.locator('.studio-steam-tab').count(), 0);
      await command('studio.internalOpenSteamTool', 'trace');
      await tools.locator('.studio-steam-editors[data-tool=trace]:visible .tab.active .tab-actions .action-label').click(); await hidden();
      await command('studio.internalOpenSteamTool', 'editor');
      await tools.locator('.studio-steam-tab[data-tab=editor] .studio-steam-tab-close').click(); await hidden();
      const source = path.join(project, 'index.ts');
      await call({ action: 'file', path: source, column: 1 });
      await tools.locator('.studio-steam-editors[data-tool=editor]:visible .tab.active .tab-actions .action-label').click(); await hidden();
      await command('studio.openSteamTools'); await tools.locator('.studio-steam-tools h2').waitFor({ timeout: 5000 });
      await command('studio.internalOpenSteamTool', 'editor'); await command('studio.internalOpenSteamTool', 'trace');
      await command('studio.internalCloseAllSteamTabs', 'trace'); await hidden();
      check(`${language}: final category, instance, empty Editor, last file and Close All hide the tools; explicit reopen still works`);
      continue;
    }
    const documentUri = await call({ action: 'untitled', text: 'Preserve this unsaved document during mode switches.' });
    if (sidebarTabsOnly || process.env.STEAMHARNESS_UI_FOCUS === 'project-window') {
      const dock = page.locator('.studio-steam-window-chrome');
      const toolbar = page.locator('.part.titlebar .titlebar-right .action-toolbar-container');
      const togglePanel = toolbar.locator('[role=button][class*="codicon-panel-layout-icon"]');
      const toggleRight = toolbar.locator('[role=button][class*="codicon-auxiliarybar-right-"]');
      const title = dock.locator('.studio-project-label');
      const shot = name => page.screenshot({ path: path.join(proof, `${language}-project-${name}.png`) });
      const expectRail = async expanded => {
        await page.waitForFunction(expanded => document.querySelector('.studio-steam-window-chrome').classList.contains('studio-rail-open') === expanded, expanded);
        const inSidebar = expanded && !(await dock.locator('.studio-mode-switcher.steam').count());
        const controls = page.locator(inSidebar ? '.studio-project-header > .studio-rail-slot' : '.studio-steam-window-chrome');
        await controls.locator('.studio-mode-switcher').waitFor();
        assert.equal(await page.locator('.studio-project-search').count(), 0);
        for (const button of [ide, steam, dock.locator('.studio-project-name')]) {
          await button.click({ trial: true, timeout: 5000 });
        }
        if (inSidebar) {
          const activities = page.locator('.studio-project-header > .composite-bar-container');
          const [modeBounds, activityBounds] = await Promise.all(
            [controls.locator('.studio-mode-switcher'), activities].map(locator => locator.boundingBox()));
          assert.ok(modeBounds && activityBounds);
          assert.ok(modeBounds.y + modeBounds.height <= activityBounds.y,
            'The switcher must leave the native activity bar unobstructed');
          await activities.locator('.action-item[data-studio-label]:visible').first().click({ trial: true, timeout: 5000 });
        }
      };
      await command('workbench.view.explorer');
      await expectRail(true);
      const runMenu = async () => {
        await dock.locator('.menubar-menu-button').first().click();
        const menus = page.locator('.monaco-menu:visible');
        await menus.getByText(/^Run$|^运行(?:\(R\))?$/).first().hover({ timeout: 4000 });
        const run = menus.getByText(language === 'en' ? 'Run Project' : '运行项目', { exact: true });
        const inSteam = menus.getByText(language === 'en' ? 'Run in Steam Mode' : '以 Steam 运行', { exact: true });
        await run.waitFor({ timeout: 4000 }); await inSteam.waitFor({ timeout: 4000 });
        // The native menu suppresses mouse-up while its opening animation is running.
        await page.waitForTimeout(180);
        assert.equal(await menus.last().locator('.action-item.disabled:visible').count(), 0, await menus.last().innerText());
        assert.ok(await menus.first().locator('.action-item:visible').first().evaluate(node => {
          const rect = node.getBoundingClientRect();
          return node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
        }), 'The project caption must not cover the first menu item');
        assert.equal(await menus.last().locator('.action-item:visible:not(.separator)').count(), 2);
        await shot('run-menu');
        return { run, inSteam };
      };
      assert.equal(await title.textContent(), manifest.projectInfo.localizedNames[language === 'en' ? 'en' : 'zh-CN']);
      await shot('ide');
      await dock.locator('.studio-project-avatar').waitFor();
      assert.ok(await dock.locator('.studio-project-avatar').evaluate(image => image.naturalWidth > 0));
      const profile = page.locator('.studio-project-account .studio-profile-item .action-label');
      const photo = profile.locator('img.accounts-avatar:visible');
      const expectProfile = async (inSteam = false, visibleInSteam = true) => {
        if (inSteam) {
          assert.equal(await page.locator('.studio-steam-tools-chrome .studio-project-account').count(), 0);
          if (!visibleInSteam) {
            await page.locator('.studio-steam-account-chrome').waitFor({ state: 'hidden', timeout: 5000 });
            return null;
          }
          await page.locator('.studio-steam-account-chrome').waitFor({ state: 'visible', timeout: 5000 });
          await profile.click({ trial: true, timeout: 5000 });
          assert.equal(await profile.evaluate(node => !!node.closest('.studio-steam-account-chrome')), true);
          assert.ok((await profile.innerText()).trim().length > 0);
          const box = await profile.boundingBox();
          const viewport = page.viewportSize();
          assert.ok(box.x >= 0 && box.y + box.height <= viewport.height && box.y >= viewport.height - 56, JSON.stringify({ box, viewport }));
          return box;
        }
        await profile.click({ trial: true, timeout: 5000 });
        assert.equal(await page.locator('.studio-global-action').count(), 1);
        assert.equal(await page.locator('.studio-project-footer, .studio-footer-name').count(), 0);
        assert.equal(await profile.innerText(), '');
        assert.equal(await profile.evaluate(node => !!node.closest('.titlebar-right')), true);
        const box = await profile.boundingBox();
        const control = await toggleRight.boundingBox();
        assert.ok(box.y >= 0 && box.y + box.height <= 52 && box.x + box.width <= page.viewportSize().width && box.width >= 28, JSON.stringify(box));
        assert.ok(box.x >= control.x + control.width && Math.abs(box.y + box.height / 2 - control.y - control.height / 2) < 2, JSON.stringify({ box, control }));
        return box;
      };
      const account = { status: 'authenticated', hasAccount: true, name: 'Studio Demo', avatarUrl: generatedAvatarUrl('studio-demo'), labels: { signIn: language === 'en' ? 'Sign In' : '登录' } };
      await command('studio.internalUpdateAccountMenuState', account);
      await photo.evaluate(image => image.decode());
      const accountBox = await expectProfile();
      const initialPhoto = await photo.elementHandle();
      assert.equal((await photo.boundingBox()).width, 24);
      await command('studio.internalUpdateAccountMenuState', { ...account, name: 'A very long profile name '.repeat(5) });
      assert.deepEqual(await expectProfile(), accountBox);
      await command('studio.internalUpdateAccountMenuState', account);
      const aux = page.locator('.part.auxiliarybar');
      const maximize = toolbar.locator('.codicon-auxiliarybar-maximize');
      const dockedTitle = page.locator('.part.auxiliarybar.studio-docked-auxiliary > .title');
      const expectDocked = async () => {
        // The title toolbar is rebuilt on maximize. Read a single layout frame after it settles.
        await page.waitForFunction(() => {
          const pane = document.querySelector('.part.auxiliarybar.studio-docked-auxiliary');
          const row = pane?.querySelector(':scope > .title');
          const toolbar = document.querySelector('.part.titlebar .titlebar-right .action-toolbar-container');
          if (!row || !toolbar) return false;
          const buttons = ['.codicon-auxiliarybar-maximize', '[class*="codicon-panel-layout-icon"]', '[class*="codicon-auxiliarybar-right-"]']
            .map(selector => toolbar.querySelector(selector));
          if (!buttons.every(button => {
            if (!button) return false;
            const rect = button.getBoundingClientRect();
            const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
            return button.contains(hit) && getComputedStyle(button.closest('.action-item')).getPropertyValue('-webkit-app-region') === 'no-drag';
          })) return false;
          const [expand, panel, hide] = buttons.map(button => button.getBoundingClientRect());
          const frame = getComputedStyle(row, '::before'), tabs = row.getBoundingClientRect(), card = pane.getBoundingClientRect();
          const content = pane.querySelector(':scope > .content').getBoundingClientRect();
          return frame.pointerEvents === 'none' && Math.abs(parseFloat(frame.left) - card.x) < 1 && Math.abs(parseFloat(frame.width) - card.width) < 1
            && parseFloat(frame.top) <= 5 && Math.abs(parseFloat(frame.top) + parseFloat(frame.height) - content.y) <= 1
            && tabs.height <= 32 && tabs.right <= toolbar.getBoundingClientRect().left + 1 && expand.x < panel.x && panel.x < hide.x
            && Math.abs(tabs.y + tabs.height / 2 - expand.y - expand.height / 2) < 2 && expand.bottom <= content.y;
        }, undefined, { timeout: 5000 });
        assert.equal(await aux.locator('.studio-aux-controls, .codicon-auxiliarybar-maximize, .codicon-auxiliarybar-close').count(), 0);
        await page.mouse.move(640, 500);
      };
      await togglePanel.waitFor({ timeout: 5000 });
      await toggleRight.waitFor({ timeout: 5000 });
      assert.equal(await toolbar.locator('.codicon-configure-layout-icon').count(), 0);
      assert.ok((await togglePanel.boundingBox()).x < (await toggleRight.boundingBox()).x);
      if (!await aux.isVisible()) await toggleRight.click();
      await expectDocked();
      await shot('sidebar-open');
      if (sidebarTabsOnly) {
        const labels = language === 'en' ? ['Preview', 'Output', 'Changes', 'History', 'Activity', 'Diagnostics'] : ['文档预览', '输出', '更改', '历史记录', '动态', '诊断'];
        await call({ action: 'sidebarTabs', assistant: language === 'en' ? 'steamharness assistant' : 'steamharness 助手', labels });
        const row = aux.locator(':scope > .title.has-composite-bar');
        const bar = row.locator('.composite-bar-container');
        const active = bar.locator('.action-item.checked');
        const more = bar.locator('.codicon-more');
        const selectOverflow = async label => {
          await more.click();
          const item = page.locator('.monaco-menu:visible').getByText(label, { exact: true });
          await item.hover();
          // The native menu ignores mouse-up during its initial opening animation.
          await page.waitForTimeout(180);
          await item.click();
          await active.getByText(label, { exact: true }).waitFor();
        };
        await page.locator('.monaco-workbench.modern-ui-connected-editor-tabs').first().waitFor();
        const resizeSidebar = async width => {
          const bounds = await aux.boundingBox();
          const sashes = page.locator('.monaco-workbench > .monaco-grid-view .monaco-sash.vertical:not(.disabled)');
          const index = await sashes.evaluateAll((items, bounds) => items.findIndex(item => {
            const rect = item.getBoundingClientRect();
            return rect.height > bounds.height / 2 && Math.abs(rect.x + rect.width / 2 - bounds.x) < 10;
          }), bounds);
          assert.ok(index >= 0, 'Missing secondary side bar divider');
          const sash = await sashes.nth(index).boundingBox();
          const x = sash.x + sash.width / 2, y = sash.y + sash.height / 2;
          await page.mouse.move(x, y);
          await page.mouse.down();
          await page.mouse.move(x + bounds.width - width, y, { steps: 10 });
          await page.mouse.up();
          await until(() => aux.boundingBox(), rect => Math.abs(rect.width - width) < 4, 'Sidebar resize did not settle', 5000);
        };
        await resizeSidebar(445);
        await bar.getByText(labels[0], { exact: true }).click();
        await active.getByText(labels[0], { exact: true }).waitFor();
        await active.locator('.tab-connected-edge').waitFor({ state: 'attached' });
        await resizeSidebar(248);
        await selectOverflow(labels.at(-1));
        await toggleRight.click();
        await aux.waitFor({ state: 'hidden' });
        await toggleRight.click();
        await active.getByText(labels.at(-1), { exact: true }).waitFor();
        await shot('sidebar-narrow');
        await resizeSidebar(445);
        const output = bar.getByText(labels[1], { exact: true });
        if (await output.isVisible()) await output.click();
        else await selectOverflow(labels[1]);
        await active.getByText(labels[1], { exact: true }).waitFor();
        await maximize.click();
        await page.locator('.part.editor').first().waitFor({ state: 'hidden', timeout: 5000 });
        await expectDocked();
        await shot('sidebar-maximized');
        await maximize.click();
        await page.locator('.part.editor').first().waitFor({ timeout: 5000 });
        await until(() => aux.boundingBox(), rect => Math.abs(rect.width - 445) < 4, 'Restore did not recover sidebar width', 5000);
        await expectDocked();
        await toggleRight.click();
        await aux.waitFor({ state: 'hidden' });
        await toggleRight.click();
        await active.getByText(labels[1], { exact: true }).waitFor();
        for (const [style, theme] of [['light', 'Default Light Modern'], ['dark', 'Default Dark Modern']]) {
          await call({ action: 'theme', theme });
          await page.locator(`.monaco-workbench.${style === 'light' ? 'vs' : 'vs-dark'}`).first().waitFor();
          await expectDocked();
          const [endTab, expand, hide, bounds] = await Promise.all([more, maximize, toggleRight, aux].map(item => item.boundingBox()));
          assert.ok(endTab.x + endTab.width <= expand.x && hide.x + hide.width <= bounds.x + bounds.width + 1);
          await page.mouse.move(640, 500);
          await shot(`sidebar-${style}`);
        }
        await call({ action: 'configure', key: 'workbench.secondarySideBar.showLabels', value: false });
        await bar.locator('.action-item.checked.icon').waitFor();
        await call({ action: 'configure', key: 'workbench.secondarySideBar.showLabels', value: true });
        await active.getByText(labels[1], { exact: true }).waitFor();
        // Simulate the reserved system-button rectangle inside the native title bar.
        await toolbar.evaluate(node => {
          const buttons = document.createElement('div');
          buttons.className = 'window-controls-container';
          buttons.dataset.testControls = 'true';
          buttons.style.cssText = 'width:138px;display:flex';
          node.parentElement.querySelector('.studio-project-account').after(buttons);
        });
        const system = page.locator('.titlebar-right [data-test-controls]');
        await until(async () => {
          const tab = await row.boundingBox(), buttons = await toolbar.boundingBox();
          return tab.x + tab.width <= buttons.x + 1;
        }, Boolean, 'Sidebar tabs cover Windows title actions', 5000);
        await expectDocked();
        const windowsAccount = await expectProfile();
        assert.ok(windowsAccount.x + windowsAccount.width <= (await system.boundingBox()).x);
        await resizeSidebar(248);
        await dockedTitle.waitFor({ state: 'hidden', timeout: 5000 });
        await active.click({ trial: true, timeout: 3000 });
        await shot('sidebar-windows-narrow');
        await toggleRight.click();
        await aux.waitFor({ state: 'hidden' });
        await toggleRight.click();
        await aux.waitFor();
        await resizeSidebar(300);
        await system.evaluate(node => node.remove());
        await expectDocked();
        check(`${language}: connected sidebar tabs, resizing, overflow, hide/restore, themes and icon preference`);
        continue;
      }
      await toggleRight.click();
      await aux.waitFor({ state: 'hidden' });
      await toolbar.locator('.codicon-auxiliarybar-right-off-layout-icon').waitFor({ timeout: 5000 });
      await maximize.waitFor({ state: 'hidden' });
      assert.ok(await toolbar.evaluate(node => parseFloat(getComputedStyle(node, '::before').width) > 0));
      await page.mouse.move(640, 500);
      await shot('sidebar-closed');
      await toggleRight.click();
      await aux.waitFor();
      await toolbar.locator('.codicon-auxiliarybar-right-layout-icon').waitFor({ timeout: 5000 });
      await toggleRight.click();
      await aux.waitFor({ state: 'hidden' });
      await toggleRight.click();
      await expectDocked();
      const overview = page.locator('.part.editor .editor-container .studio-start:visible');
      await dock.locator('.studio-project-name').click();
      await overview.waitFor();
      await overview.locator('.lp-detail-head').first().waitFor();
      await dock.locator('.studio-project-name').click();
      assert.equal(await page.locator('.quick-input-widget:visible').count(), 0);
      const inactiveTab = page.locator('.studio-title-tabs .tab:not(.active):not(.selected)').first();
      const [tab, fill] = await Promise.all([inactiveTab.boundingBox(), inactiveTab.locator('.tab-fill').boundingBox()]);
      assert.ok(tab && fill && fill.height >= tab.height - 2 && fill.height < tab.height && fill.width < tab.width,
        'Inactive editor tabs should fill the title row with a narrow gutter on each side');
      await shot('overview');
      await command('workbench.action.closeActiveEditor');
      await overview.waitFor({ state: 'hidden' });
      await command('studio.internalUpdateAccountMenuState', { ...account, hasAccount: false, status: 'signed-out' });
      assert.equal(await photo.count(), 0);
      assert.equal(await profile.evaluate(node => getComputedStyle(node, '::before').display !== 'none'), true);
      await expectProfile();
      await command('studio.internalUpdateAccountMenuState', account);
      assert.ok(await page.locator('.studio-project-header .studio-activity-label:visible').count() >= 2);
      const clipped = await page.locator('.studio-project-header .studio-activity-label:visible').evaluateAll(labels => labels.flatMap(label => {
        const rect = label.getBoundingClientRect(), errors = [];
        if (rect.height < 15 || label.scrollHeight > label.clientHeight + 1) errors.push([label.textContent, rect.height, label.scrollHeight, getComputedStyle(label).lineHeight]);
        for (let node = label.parentElement; node && !node.classList.contains('part'); node = node.parentElement) {
          const box = node.getBoundingClientRect(), style = getComputedStyle(node);
          if (rect.bottom > box.bottom + 1 || rect.top < box.top - 1) errors.push([node.className, box.height, style.maxHeight, style.overflow]);
        }
        return errors;
      }));
      assert.deepEqual(clipped, []);
      await page.locator('.studio-title-tabs .tab.active').click({ trial: true, timeout: 5000 });
      await command('workbench.action.positionPanelTop');
      await command('workbench.action.alignPanelJustify');
      if (!(await partState()).panel.visible) await command('workbench.action.togglePanel');
      const panel = page.locator('.part.panel');
      await panel.waitFor();
      await shot('ide-panel');
      const panelRect = await panel.boundingBox();
      const panelHit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('.part')?.classList.contains('panel'),
        { x: panelRect.x + 60, y: panelRect.y + 16 });
      assert.equal(panelHit, true, 'Project navigation must not mask the upper panel');
      await command('workbench.action.alignPanelCenter');
      await command('workbench.action.positionPanelBottom');
      await command('workbench.action.closePanel');
      await expectRail(true);
      for (const position of ['bottom', 'hide', 'default', 'top']) {
        await command(`workbench.action.activityBarLocation.${position}`);
        await expectRail(position === 'top');
        await expectProfile();
      }
      const panelWasVisible = await panel.isVisible();
      await togglePanel.click();
      await panel.waitFor({ state: panelWasVisible ? 'hidden' : 'visible' });
      await toolbar.locator(panelWasVisible ? '.codicon-panel-layout-icon-off' : '.codicon-panel-layout-icon').waitFor({ timeout: 5000 });
      await togglePanel.click();
      await panel.waitFor({ state: panelWasVisible ? 'visible' : 'hidden' });
      const assertEditorBounds = async () => {
        await page.waitForFunction(() => {
          const strips = [...document.querySelectorAll('.studio-title-tabs')].filter(node => node.getBoundingClientRect().width);
          const tools = document.querySelector('.part.titlebar .titlebar-right .action-toolbar-container').getBoundingClientRect();
          return strips.length > 0 && strips.every(node => {
            const group = node.closest('.editor-group-container').getBoundingClientRect(), box = node.getBoundingClientRect();
            return box.left >= group.left - 1 && box.right <= group.right + 1 && box.right <= tools.left + 1
              && Math.abs(box.right - Math.min(group.right, tools.left)) <= 6;
          });
        }, undefined, { timeout: 5000 });
      };
      await assertEditorBounds();
      const splitRight = page.locator('.studio-title-tabs .editor-actions .codicon-split-horizontal').first();
      await splitRight.click({ timeout: 5000 });
      await until(() => page.locator('.part.editor .editor-group-container:visible').count(), count => count === 2, 'Could not split the editor');
      const strips = page.locator('.studio-title-tabs:visible');
      await until(() => strips.count(), count => count === 2, 'Missing split title strips', 5000);
      await assertEditorBounds();
      await shot('split');
      for (const index of [0, 1]) await strips.nth(index).locator('.tab.active').click();
      const columns = await strips.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()).sort((a, b) => a.x - b.x));
      assert.ok(Math.abs(columns[0].right - columns[1].left) < 2 && columns[0].top === columns[1].top, JSON.stringify(columns));
      const originalAux = await aux.boundingBox();
      const resizeRight = async width => {
        const current = await aux.boundingBox();
        const divider = await page.locator('.monaco-workbench > .monaco-grid-view .monaco-sash.vertical').evaluateAll((nodes, edge) =>
          nodes.map(node => node.getBoundingClientRect()).find(rect => rect.height > 400 && Math.abs(rect.x + rect.width / 2 - edge) < 6)?.toJSON(), current.x);
        assert.ok(divider, 'The right sidebar must have a draggable divider');
        const x = divider.x + divider.width / 2, y = divider.y + divider.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + current.width - width, y, { steps: 10 });
        await page.mouse.up();
        await page.mouse.move(680, 360);
        await until(() => aux.boundingBox(), rect => Math.abs(rect.width - width) < 2, 'Right sidebar did not resize', 5000);
        await assertEditorBounds();
      };
      await resizeRight(originalAux.width + 164);
      await shot('split-wide-sidebar');
      await resizeRight(originalAux.width);
      await toggleRight.click(); await aux.waitFor({ state: 'hidden' });
      await assertEditorBounds();
      await toggleRight.click(); await aux.waitFor();
      await assertEditorBounds();
      await strips.last().locator('.editor-actions .codicon-toolbar-more').click();
      await page.locator('.context-view .monaco-menu:visible').first().waitFor();
      await page.keyboard.press('Escape');
      const closeGroup = strips.last().locator('.editor-layout-actions .codicon-close');
      assert.equal(await closeGroup.evaluate(node => getComputedStyle(node.closest('.editor-layout-actions')).getPropertyValue('-webkit-app-region')), 'no-drag');
      await closeGroup.click({ timeout: 5000 });
      await until(() => strips.count(), count => count === 1, 'Close Group did not remove the second column', 5000);
      assert.equal(await aux.isVisible(), true);
      await assertEditorBounds();
      await splitRight.click({ timeout: 5000 });
      await until(() => strips.count(), count => count === 2, 'Could not split again', 5000);
      const active = page.locator('.part.editor .editor-group-container.active .studio-title-tabs');
      const activeStrip = await active.elementHandle();
      await page.locator('.part.editor .editor-group-container:not(.active) .studio-title-tabs .editor-layout-actions .codicon-close').click({ timeout: 5000 });
      await until(() => strips.count(), count => count === 1, 'Inactive group did not close', 5000);
      assert.equal(await activeStrip.evaluate(node => node.isConnected), true, 'Closing the inactive group must not remove the selected group');
      assert.equal(await strips.locator('.tab.dirty').count(), 1);
      check(`${language}: split, More and Close Group stay within editor columns; the two layout toggles work independently`);
      await page.locator('.studio-title-tabs .tab.active').waitFor();
      await dock.locator('.studio-sidebar-toggle').click();
      await expectRail(false);
      await expectProfile();
      await shot('ide-compact');
      await dock.locator('.studio-sidebar-toggle').click();
      await expectRail(true);
      await (await runMenu()).run.click();
      assert.equal(await (await projectFrame()).locator('#web-account:visible').count(), 0);
      await (await runMenu()).inSteam.click();
      await page.locator('.studio-mode-switcher.steam[aria-busy=false]').waitFor();
      const frame = await projectFrame();
      await frame.locator('#app[data-studio-window-chrome]').waitFor();
      if (!await frame.locator('#hide-menu').isVisible()) await frame.locator('#menu-toggle').click();
      await expectRail(true);
      const menu = frame.locator('#project-menu');
      assert.ok(Math.abs((await menu.boundingBox()).width - (await dock.boundingBox()).width) <= 2);
      await frame.locator('#message').fill('Preserve this draft.');
      assert.equal(await frame.locator('#web-account:visible').count(), 0);
      await expectProfile(true);
      await shot('steam');
      await command('setContext', 'studio.accountAvailable', true);
      const openSteamAccount = async () => {
        await profile.click();
        const popup = page.locator('.studio-account-menu');
        await popup.locator('[data-command="studio.openAccount"]').click({ trial: true, timeout: 5000 });
        await page.keyboard.press('Escape');
        await popup.waitFor({ state: 'hidden' });
        assert.equal(await frame.locator('#message').inputValue(), 'Preserve this draft.');
      };
      await openSteamAccount();
      await dock.locator('.studio-project-name').click();
      await overview.waitFor();
      await shot('steam-overview');
      assert.equal(await frame.locator('#message').inputValue(), 'Preserve this draft.');
      await command('workbench.action.closeActiveEditor');
      await overview.waitFor({ state: 'hidden' });
      if (await toggleTools.getAttribute('aria-expanded') === 'true') {
        await toggleTools.click();
        await aux.waitFor({ state: 'hidden', timeout: 5000 });
      }
      await frame.locator('#hide-menu').click();
      await expectRail(false);
      await expectProfile(true, false);
      await frame.locator('#menu-toggle').click();
      await expectRail(true);
      await expectProfile(true, true);
      await command('studio.internalOpenSteamTool', 'editor');
      await page.locator('.studio-steam-tab.active[data-tab=editor]').waitFor();
      const files = page.locator('.studio-steam-toggle-files');
      await files.click();
      await page.locator('.studio-steam-code-sidebar .part.sidebar').waitFor();
      await expectProfile(true);
      await files.click();
      await page.locator('.studio-steam-code-sidebar .part.sidebar').waitFor({ state: 'hidden' });
      await openSteamAccount();
      await shot('tools');
      await page.setViewportSize({ width: 1100, height: 560 });
      await expectRail(true);
      await frame.locator('#project-info').click();
      const info = frame.locator('dialog.project-information-dialog[open]');
      await info.waitFor();
      const infoBox = await info.boundingBox(), railBox = await dock.boundingBox();
      await shot('steam-dialog');
      assert.ok(infoBox.y >= railBox.y + railBox.height || infoBox.x >= railBox.x + railBox.width, JSON.stringify({ infoBox, railBox }));
      await info.locator(':scope > header > button').last().click();
      await info.waitFor({ state: 'hidden' });
      await page.setViewportSize({ width: 810, height: 640 });
      await expectRail(false);
      await expectProfile(true);
      await shot('narrow');
      // The browser workbench has no Electron overlay. Mount the same reserved
      // rectangle inside the real tools row, without driving any desktop UI.
      const toolsTitle = page.locator('.part.auxiliarybar > .title');
      await toolsTitle.evaluate(node => {
        const system = document.createElement('div');
        system.className = 'window-controls-container';
        system.dataset.testControls = 'true';
        system.style.width = '138px';
        // Playwright's viewport can match screen.height (browser fullscreen).
        system.style.display = 'flex';
        node.querySelector('.studio-steam-tools-chrome').appendChild(system);
      });
      const reserved = toolsTitle.locator('[data-test-controls]');
      const activeTool = toolsTitle.locator('.studio-steam-tab.active');
      await until(async () => {
        const system = await reserved.boundingBox(), active = await activeTool.boundingBox();
        return system && active && active.y >= system.y + system.height - 1;
      }, Boolean, 'Native buttons must have a separate row in a narrow Steam tool area', 3000);
      for (const button of [activeTool.locator('[role=tab]'), toolsTitle.locator('.studio-steam-add-tab'), files, toggleTools]) {
        await button.click({ trial: true, timeout: 3000 });
      }
      await profile.click({ trial: true, timeout: 3000 });
      const windowsProfile = await profile.boundingBox(), system = await reserved.boundingBox();
      assert.ok(windowsProfile.x + windowsProfile.width <= system.x && windowsProfile.y + windowsProfile.height <= system.y + system.height);
      const fileBar = await page.locator('.studio-steam-editors:visible .tabs-container').first().boundingBox();
      const header = await toolsTitle.boundingBox();
      assert.ok(fileBar.y >= header.y + header.height - 1, 'The second tools row must not cover the file tabs');
      await shot('windows-tools');
      await page.setViewportSize({ width: 1440, height: 800 });
      await until(async () => (await toolsTitle.boundingBox())?.height, height => height === 52, 'The wide tools row did not return');
      await reserved.evaluate(node => node.remove());
      await page.setViewportSize({ width: 810, height: 640 });
      await until(partState, state => state.auxiliarybar.width === 280, 'Steam tools did not finish resizing', 5000);
      await expectRail(false);
      assert.equal(await dockedTitle.count(), 0);
      await toggleTools.click();
      await aux.waitFor({ state: 'hidden', timeout: 5000 });
      await expectRail(true);
      await call({ action: 'theme', theme: 'Default Dark Modern' });
      await page.locator('.monaco-workbench.vs-dark').waitFor();
      await shot('dark');
      await ide.click();
      await page.locator('.studio-mode-switcher:not(.steam)[aria-busy=false]').waitFor();
      await page.setViewportSize({ width: 1440, height: 960 });
      await expectRail(true);
      await expectProfile();
      assert.ok(await photo.evaluate((image, initial) => image === initial, initialPhoto), 'The same account must survive IDE and Steam mode changes');
      check(`${language}: one fixed account avatar, no footer or settings gear, including narrow Windows and Steam tool layouts`);
      assert.ok((await call({ action: 'state' })).groups.flatMap(group => group.tabs).some(tab => tab.dirty));
      await steam.click();
      assert.equal(await (await projectFrame()).locator('#message').inputValue(), 'Preserve this draft.');
      assert.ok(!consoleMessages.some(message => /Maximum call stack size exceeded|Splitview: Failed to set visible view/.test(message)),
        'Hiding a Steam tool must not activate its embedded editor and reopen the sidebar');
      check(`${language}: native project header, sidebar, command picker, tool editor, responsive layout and preserved drafts`);
      continue;
    }
    if (attachmentPreviewOnly) {
      const name = 'assistant-attachment.xlsx', cell = 'Assistant XLSX preview';
      const client = path.join(directory, 'browser-input'), clientFolder = path.join(client, 'browser-folder');
      await mkdir(path.join(clientFolder, 'nested'), { recursive: true });
      await writeFile(path.join(clientFolder, 'nested/note.txt'), 'Browser folder contents');
      const file = path.join(client, name), workspaceUploads = path.join(folder, '.steamharness', 'conversation-uploads');
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([[cell, 42]]), 'Results');
      const original = XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' });
      await writeFile(file, original);
      const assistant = () => until(async () => {
        for (const candidate of page.frames()) {
          if (!await candidate.locator('body[data-surface=assistant] #attach:enabled').isVisible().catch(() => false)) continue;
          let visible = true;
          for (let current = candidate; current.parentFrame(); current = current.parentFrame()) {
            if (!await (await current.frameElement()).isVisible()) { visible = false; break; }
          }
          if (visible) return candidate;
        }
      }, Boolean, 'Assistant composer did not open', 90_000);
      const attach = async (frame, kind, source) => {
        const cards = frame.locator('#draft-attachments .path-reference-open').filter({ hasText: path.basename(source) });
        const previous = await cards.count();
        await frame.locator('#attach').click();
        const [chooser] = await Promise.all([page.waitForEvent('filechooser'), frame.locator(`#conversation-file-menu [data-kind=${kind}]`).click()]);
        await chooser.setFiles(source);
        const card = cards.nth(previous); await card.waitFor();
        assert.match(await card.innerText(), /Uploaded copy|已上传副本/);
        const copied = await card.locator('..').getAttribute('data-path');
        assert.equal(path.dirname(path.dirname(copied)), workspaceUploads);
        return { card, copied };
      };
      const assertPreview = async (mode, editor, copied, expected = 'opens') => {
        await editor.locator('.tab.active').filter({ hasText: name }).waitFor();
        await until(async () => {
          for (const candidate of page.frames()) {
            if (await candidate.locator('[data-cell=A1]').filter({ hasText: cell }).isVisible().catch(() => false)) {
              const bounds = await candidate.locator('#preview-app').boundingBox(), target = await editor.boundingBox();
              if (bounds && target && bounds.x >= target.x - 1 && bounds.x < target.x + target.width) { return true; }
            }
          }
        }, Boolean, `${mode}: the XLSX tab did not render its cells`, 20_000);
        const tabs = (await call({ action: 'state' })).groups.flatMap(group => group.tabs).filter(tab => tab.uri === pathToFileURL(copied).href);
        assert.equal(tabs.length, 1, `${mode}: there must be exactly one tab for the attachment`);
        assert.equal(tabs[0].viewType, 'studio.documentPreview');
        assert.deepEqual(await readFile(copied), original);
        await page.screenshot({ path: path.join(proof, `${language}-${mode}-attachment-${expected}.png`) });
        check(`${language}: ${mode} ${expected} the uploaded XLSX in a visible editor tab`);
      };
      await command('studio.enterSteamMode'); await projectFrame();
      await command('studio.internalOpenSteamTool', 'assistant');
      const steamAssistant = await assistant(), steam = await attach(steamAssistant, 'files', file);
      const steamEditor = page.locator('.part.auxiliarybar .studio-steam-editors[data-tool=editor]:visible');
      await steam.card.click(); await assertPreview('steam', steamEditor, steam.copied);
      await command('studio.internalOpenSteamTool', 'assistant');
      await steam.card.press('Enter'); await assertPreview('steam', steamEditor, steam.copied, 'reopens');
      await command('workbench.action.closeActiveEditor');
      await command('studio.enterIdeMode'); await command('studio.openAssistant');
      const ideAssistant = await assistant();
      const uploadedFolder = await attach(ideAssistant, 'folders', clientFolder);
      assert.equal(await readFile(path.join(uploadedFolder.copied, 'nested/note.txt'), 'utf8'), 'Browser folder contents');
      assert.match(await uploadedFolder.card.getAttribute('title'), /^(File details|文件信息)/);
      await uploadedFolder.card.click();
      const details = ideAssistant.locator('.attachment-details-dialog[open]');
      await details.locator('code').waitFor();
      assert.equal(await details.locator('code').innerText(), uploadedFolder.copied);
      await details.press('Escape');
      check(`${language}: the browser folder keeps its hierarchy and shows its execution-host path`);
      const ide = await attach(ideAssistant, 'files', file);
      await ide.card.click();
      await assertPreview('ide', page.locator('.part.editor:not(.studio-steam-editors):visible'), ide.copied);
      assert.notEqual(ide.copied, steam.copied, 'Uploads of the same name must not overwrite one another');
      assert.deepEqual(await readFile(file), original, 'Opening the preview must not change the original');
      continue;
    }
    if (toolsToggleOnly) {
      await page.locator('.monaco-workbench.studio-narrow-titlebar').waitFor();
      await steam.click();
      await page.locator('.studio-mode-switcher.steam[aria-busy=false]').waitFor();
      const frame = await projectFrame();
      await frame.locator('#app[data-studio-window-chrome]').waitFor();
      const assertToggle = async expanded => {
        await until(partState, state => state.auxiliarybar.visible === expanded, `Tools did not ${expanded ? 'open' : 'close'}`);
        assert.equal(await toggleTools.getAttribute('aria-expanded'), String(expanded));
        assert.equal(await toggleTools.getAttribute('aria-label'), (language === 'en'
          ? expanded ? 'Hide Tools' : 'Show Tools' : expanded ? '隐藏工具区' : '显示工具区'));
        await toggleTools.waitFor();
        const geometry = await toggleTools.evaluate(button => {
          const bounds = button.getBoundingClientRect();
          const regions = [...document.querySelectorAll('.studio-project-drag-region')].map(region => region.getBoundingClientRect());
          // The Web workbench does not consume native drag clicks. Check the region geometry too.
          return {
            hit: button.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)),
            noDrag: getComputedStyle(button).getPropertyValue('-webkit-app-region') === 'no-drag',
            reported: regions.some(region => region.width > 0 && region.height > 0),
            overlap: regions.filter(region => Math.min(region.right, bounds.right) - Math.max(region.left, bounds.left) > 0.5
              && Math.min(region.bottom, bounds.bottom) - Math.max(region.top, bounds.top) > 0.5).map(region => region.toJSON()),
          };
        });
        assert.equal(geometry.hit, true, JSON.stringify(geometry));
        assert.equal(geometry.noDrag, true);
        assert.deepEqual(geometry.overlap, [], 'The project drag surface must not cover the native Tools button');
        if (!expanded) { assert.equal(geometry.reported, true, 'The rest of the header must still be draggable'); }
      };
      await until(() => page.locator('.studio-project-drag-region').count(), count => count > 0, 'Project drag regions did not reach the workbench');
      for (const width of [800, 1440, 760]) {
        if (width !== 800) { await page.setViewportSize({ width, height: 960 }); }
        await assertToggle(false);
        await toggleTools.click(); await assertToggle(true);
        await toggleTools.click(); await assertToggle(false);
      }
      assert.equal(frame.isDetached(), false);
      await page.screenshot({ path: path.join(proof, `${language}-tools-toggle.png`) });
      check(`${language}: the Steam Tools button is visible and clickable without a resize, across widths, and clear of project drag regions`);
      continue;
    }
    const before = await partState();
    const layoutButtons = page.locator('.titlebar-right .action-toolbar-container :is([class*="codicon-panel-"], [class*="codicon-auxiliarybar-"][class*="layout-icon"], .codicon-configure-layout-icon)');
    const ideLayoutButtons = await layoutButtons.count(); assert.ok(ideLayoutButtons > 0);

    if (process.env.STEAMHARNESS_UI_FOCUS === 'panel-state') {
      const roundTrip = async name => {
        const initial = await partState();
        const panel = await page.locator('.part.panel').boundingBox();
        const terminals = (await call({ action: 'state' })).terminals;
        await command('studio.enterSteamMode');
        await until(() => page.locator('.studio-mode-switcher').getAttribute('aria-busy'), value => value === 'false', 'Steam mode did not finish');
        assert.equal((await partState()).panel.visible, false);
        await command('studio.enterIdeMode');
        await until(() => page.locator('.studio-mode-switcher').getAttribute('aria-busy'), value => value === 'false', 'IDE mode did not finish');
        await pause(300);
        const restored = await partState();
        assert.deepEqual(Object.values(restored).map(part => part.visible), Object.values(initial).map(part => part.visible), `${language}: ${name} must restore the original IDE parts`);
        if (initial.panel.visible) {
          assert.ok(Math.abs((await page.locator('.part.panel').boundingBox()).height - panel.height) <= 1, `${name} must restore the original panel height`);
        }
        assert.deepEqual((await call({ action: 'state' })).terminals, terminals, 'Switching modes must retain terminal sessions');
        check(`${language}: ${name} preserves IDE panel visibility and terminal sessions`);
      };
      await command('workbench.action.terminal.killAll');
      await command('workbench.action.closePanel');
      await roundTrip('closed panel without terminals');
      await command('workbench.action.terminal.new');
      await page.locator('.part.panel .integrated-terminal').waitFor();
      await until(() => call({ action: 'state' }), state => state.terminals.length === 1 && !!state.terminals[0], 'The terminal did not finish starting');
      await command('workbench.action.closePanel');
      await roundTrip('closed panel with an existing terminal');
      await roundTrip('repeated round trip with a closed terminal panel');
      await command('workbench.action.terminal.focus');
      await page.locator('.part.panel .integrated-terminal').waitFor();
      await roundTrip('open terminal panel');
      await command('workbench.action.toggleMaximizedPanel');
      await roundTrip('maximized terminal panel');
      continue;
    }

    // Hold the real result iframe so startup and cancellation cannot pass on an already loaded page.
    let releaseFrame, frameHeld = false;
    const frameGate = new Promise(resolve => { releaseFrame = resolve; });
    const frameRoute = url => url.hostname === '127.0.0.1' && url.pathname === '/entries/main/' && url.searchParams.has('projectLocale');
    await context.route(frameRoute, async route => {
      // A transient local host can exit when its webview is replaced.
      const html = frameHeld ? '' : await fetch(route.request().url(), { signal: AbortSignal.timeout(5_000) })
        .then(response => response.text()).catch(() => '');
      const storageKey = /<meta name="steamharness-project" content="([^"]+)"/.exec(html)?.[1];
      if (!frameHeld && storageKey?.replaceAll('\\', '/') === `projects/${manifest.id}/entries/main`) {
        frameHeld = true; await frameGate;
      }
      await route.continue();
    });
    try {
      await steam.click();
      const loading = page.locator('.studio-steam-mode .studio-mode-loading');
      await loading.waitFor();
      assert.equal(await loading.innerText(), language === 'en' ? 'Loading project...' : '正在加载项目…');
      await until(() => frameHeld, Boolean, 'The project iframe was not requested', 90_000);
      const spinner = loading.locator('.studio-mode-loading-spinner');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const rotation = () => spinner.evaluate(element => getComputedStyle(element).transform);
      const initialRotation = await rotation();
      await until(rotation, value => value !== 'none' && value !== initialRotation, 'The project loading spinner remained still', 2_000);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      try {
        await until(() => spinner.evaluate(element => getComputedStyle(element).animationName), name => name === 'none', 'The loading spinner ignored reduced motion', 2_000);
        const track = await spinner.evaluate(element => {
          const css = getComputedStyle(element);
          return { style: css.borderBottomStyle, width: css.borderBottomWidth, color: css.borderBottomColor };
        });
        assert.equal(track.style, 'solid');
        assert.equal(track.width, '2px');
        assert.notEqual(track.color, 'rgba(0, 0, 0, 0)');
      } finally { await page.emulateMedia({ reducedMotion: 'no-preference' }); }
      const loadingBounds = await loading.boundingBox();
      const editorBounds = await page.locator('.part.editor:not(.studio-steam-editors)').boundingBox();
      const chromeBounds = await page.locator('.studio-steam-window-chrome').boundingBox();
      assert.equal(await page.locator('.studio-steam-window-chrome').evaluate(element => getComputedStyle(element).getPropertyValue('-webkit-app-region')), 'drag');
      assert.ok(Math.abs(loadingBounds.y - chromeBounds.y) <= 1,
        `Loading background must cover the editor behind the Steam header: ${JSON.stringify({ loadingBounds, chromeBounds })}`);
      const coversHeader = await loading.evaluate((element, y) => {
        const { left, width } = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(left + width / 2, y)) && getComputedStyle(element).opacity === '1';
      }, chromeBounds.y + chromeBounds.height / 2);
      assert.ok(coversHeader, 'The loading background must conceal the outgoing IDE beneath the Steam header');
      const loadingDrag = page.locator('.studio-mode-loading > .studio-mode-loading-drag');
      const drag = await loadingDrag.evaluate(element => {
        const workbench = element.closest('.monaco-workbench');
        const webDisplay = getComputedStyle(element).display;
        // Probe the desktop CSS in the headless workbench without exercising any OS inputs.
        workbench.classList.remove('web');
        try {
          return { webDisplay, region: getComputedStyle(element).getPropertyValue('-webkit-app-region'),
            strip: element.getBoundingClientRect().toJSON(),
            left: workbench.querySelector('.studio-steam-window-chrome').getBoundingClientRect().right,
            right: workbench.querySelector('.studio-steam-tools-chrome').getBoundingClientRect().left };
        } finally { workbench.classList.add('web'); }
      });
      assert.equal(drag.webDisplay, 'none');
      assert.equal(drag.region, 'drag');
      assert.ok(drag.strip.width > 0 && drag.strip.left >= drag.left - 1 && drag.strip.right <= drag.right + 1, JSON.stringify(drag));
      assert.ok(Math.abs(drag.strip.top - loadingBounds.y) <= 1 && Math.abs(drag.strip.bottom - chromeBounds.y - chromeBounds.height) <= 1,
        JSON.stringify({ drag, loadingBounds, chromeBounds }));
      for (const axis of ['x', 'width']) {
        assert.ok(Math.abs(loadingBounds[axis] - editorBounds[axis]) <= 1,
          `Loading overlay must follow the settled editor layout: ${JSON.stringify({ loadingBounds, editorBounds })}`);
      }
      assert.ok(loadingBounds.y + loadingBounds.height <= editorBounds.y + editorBounds.height + 1,
        `Loading overlay must stay within the editor: ${JSON.stringify({ loadingBounds, editorBounds })}`);
      assert.equal(await page.locator('.studio-mode-switcher').getAttribute('aria-busy'), 'true');
      assert.equal(await page.locator('html.studio-mode-transition').count(), 0);
      await page.screenshot({ path: path.join(proof, `${language}-loading.png`) });
      await ide.click();
      await until(() => page.locator('.studio-mode-switcher').getAttribute('aria-busy'), value => value === 'false', 'IDE waited for the blocked project iframe');
      assert.equal(await steam.getAttribute('aria-pressed'), 'false');
      assert.equal(await page.locator('.studio-mode-loading').isVisible(), false);
      assert.equal((await call({ action: 'state' })).active, documentUri);
    } finally {
      releaseFrame(); await context.unroute(frameRoute);
    }
    check(`${language}: slow frame loading covers the Steam header gap and returning to IDE cancels the wait`);
    if (process.env.STEAMHARNESS_UI_FOCUS === 'mode-loading') continue;

    await page.evaluate(() => {
      window.studioModeTransitions = [];
      const animate = Element.prototype.animate;
      Element.prototype.animate = function(frames, options) {
        if (Array.isArray(frames) && frames.length === 2 && options?.fill === 'both') {
          window.studioModeTransitions.push({ frames, part: this.className, duration: options.duration });
        }
        return animate.call(this, frames, options);
      };
    });
    await steam.click();
    await until(() => steam.getAttribute('aria-pressed'), value => value === 'true', 'Steam mode did not activate');
    await until(() => page.locator('.studio-mode-switcher').getAttribute('aria-busy'), value => value === 'false', 'Steam mode switch did not finish');
    const during = await partState();
    assert.equal(during.activitybar.visible, false); assert.equal(during.sidebar.visible, false); assert.equal(during.panel.visible, false);
    assert.equal(during.auxiliarybar.visible, false);
    assert.equal(during.titlebar.visible, false); assert.equal(during.statusbar.visible, false);
    assert.equal(await layoutButtons.count(), 0);
    await toggleTools.waitFor();
    assert.equal(await toggleTools.getAttribute('aria-label'), language === 'en' ? 'Show Tools' : '显示工具区');
    assert.equal(await toggleTools.getAttribute('aria-expanded'), 'false');
    await toggleTools.click();
    await until(partState, state => state.auxiliarybar.visible, 'Tools did not open on request');
    const toolsGrid = page.locator('.studio-steam-tools:visible');
    await toolsGrid.locator('.studio-steam-tool[data-tool="editor"]').waitFor();
    assert.equal(await toolsGrid.locator('.studio-steam-tool[data-tool="info"]').count(), 0);
    assert.deepEqual(await toolsGrid.locator('.studio-steam-tool').evaluateAll(nodes => nodes.map(node => node.dataset.tool)),
      ['editor', 'settings', 'assistant', 'trace', 'terminal', 'browser', 'project']);
    await page.locator('.studio-steam-add-tab:visible').click();
    const toolsMenu = page.locator('.monaco-menu:visible');
    await toolsMenu.getByText(language === 'en' ? 'Settings' : '设置', { exact: true }).waitFor();
    assert.equal(await toolsMenu.getByText(/^(Sign In|登录)$/i).count(), 0);
    await page.keyboard.press('Escape');
    await toolsMenu.waitFor({ state: 'hidden' });
    assert.equal(await toggleTools.getAttribute('aria-label'), language === 'en' ? 'Hide Tools' : '隐藏工具区');
    assert.equal(await toggleTools.getAttribute('aria-expanded'), 'true');
    const trailingControl = await toggleTools.evaluate(toggle => {
      const rect = toggle.getBoundingClientRect();
      const avatar = toggle.parentElement.querySelector('.studio-project-account');
      const siblings = [...toggle.parentElement.children].filter(element => element !== toggle && !element.classList.contains('window-controls-container'));
      return !avatar && siblings.every(element => !element.getBoundingClientRect().width || element.getBoundingClientRect().right <= rect.left + 1);
    });
    assert.equal(trailingControl, true, 'Tool visibility control must follow tool actions and omit the top-right account');
    assert.equal(await page.locator('.titlebar-right .action-toolbar-container :is(.codicon-close, .codicon-split-editor, .codicon-split-editor-vertical)').count(), 0);
    check(`${language}: Steam keeps only the trailing tools visibility control and removes other layout and runtime editor actions`);
    const geometry = await page.locator('.part.editor:not(.studio-steam-editors)').boundingBox(), toolsGeometry = await page.locator('.part.auxiliarybar').boundingBox();
    assert.ok(geometry.x < toolsGeometry.x && geometry.x + geometry.width <= toolsGeometry.x + 2);
    for (const rect of [geometry, toolsGeometry]) {
      assert.ok(rect.y <= 1 && Math.abs(rect.height - 960) <= 1, JSON.stringify(rect));
    }
    check(`${language}: Steam fills the window with project results and tools and removes the title and status bars`);
    const toolsWidth = async () => (await partState()).auxiliarybar.width;
    const assertToolsWidth = expected => until(toolsWidth, width => Math.abs(width - expected) < 2, `Expected tools width ${expected}`);
    const resizeTools = async width => {
      await dragToolsDivider(page, width);
      return assertToolsWidth(width);
    };
    for (const width of [1440, 1200, 1800, 1440]) {
      await page.setViewportSize({ width, height: 960 });
      await assertToolsWidth(Math.round(width / 3));
    }
    check(`${language}: tools initially use one third of the window and follow window resizing before a manual adjustment`);
    assert.equal(await page.locator('.studio-steam-empty-tabs, .studio-steam-tools-action').count(), 0);
    const cleanHeader = await page.locator('.part.auxiliarybar > .title').evaluate(title => {
      const add = title.querySelector('.studio-steam-add-tab'), list = title.querySelector('.studio-steam-tab-list');
      return { addAfter: list.nextElementSibling === add, drag: getComputedStyle(title).getPropertyValue('-webkit-app-region'),
        addDrag: getComputedStyle(add).getPropertyValue('-webkit-app-region'), controls: title.querySelectorAll('.studio-steam-tools-chrome .studio-steam-toggle-tools').length };
    });
    assert.deepEqual(cleanHeader, { addAfter: true, drag: 'drag', addDrag: 'no-drag', controls: 1 });
    check(`${language}: New follows the tool tab list and the visibility toggle stays on the right`);

    const frame = await projectFrame();
    await frame.locator('#app[data-studio-window-chrome]').waitFor();
    const assertDragRegions = async () => {
      await until(() => page.locator('.studio-project-drag-region').count(), count => count > 0, 'Project header drag regions did not reach the native renderer');
      const offset = await (await frame.frameElement()).boundingBox();
      const excluded = await frame.locator('.toolbar :is(button, .project-heading, h1, .project-name, .running-count, .studio-window-controls-slot)').evaluateAll(elements => elements
        .map(element => { const r = element.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })
        .filter(rect => rect.width > 0 && rect.height > 0));
      await until(() => page.locator('.studio-project-drag-region').evaluateAll(elements => elements.map(element => {
        const r = element.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height };
      })), regions => regions.length > 0 && regions.every(region => excluded.every(control =>
        region.x + region.width <= offset.x + control.x + .5 || region.x >= offset.x + control.x + control.width - .5
        || region.y + region.height <= offset.y + control.y + .5 || region.y >= offset.y + control.y + control.height - .5)),
      'Native project drag regions covered an interactive control or selectable title');
    };
    const assertChromeSlot = async parent => {
      await until(() => frame.locator('.studio-window-controls-slot').evaluate((slot, parent) => slot.parentElement.matches(parent), parent), Boolean, `Native controls slot did not move to ${parent}`);
      // The iframe reports its menu width on the next animation frame. Wait for
      // the host to process that message before comparing the two rectangles.
      await page.waitForFunction(open => document.querySelector('.studio-steam-window-chrome')?.classList.contains('studio-rail-open') === open,
        parent === '#project-menu', { timeout: 2000 });
      const slot = await frame.locator('.studio-window-controls-slot').boundingBox();
      const controls = await page.locator('.studio-steam-window-chrome').boundingBox();
      assert.ok(Math.abs(slot.height - controls.height) <= 1, JSON.stringify({ slot, controls }));
      // The title slot has a small inset; it only needs to reserve all space up to the end of the native controls.
      assert.ok(slot.x >= controls.x - 1 && slot.x <= controls.x + 9 && Math.abs(slot.y - controls.y) <= 1 && slot.x + slot.width >= controls.x + controls.width - 1, JSON.stringify({ slot, controls }));
      await assertDragRegions();
    };
    if (await frame.locator('#hide-menu').isVisible()) { await frame.locator('#hide-menu').click(); }
    await assertChromeSlot('.project-title');
    await page.screenshot({ path: path.join(proof, `${language}-steam-title-chrome.png`) });
    await frame.locator('#menu-toggle').click();
    await assertChromeSlot('#project-menu');
    const headingInset = await frame.locator('.project-heading').evaluate(heading =>
      heading.getBoundingClientRect().left - document.querySelector('#project-menu').getBoundingClientRect().right);
    assert.ok(Math.abs(headingInset - 16) <= 1, `Title should use the normal 16px inset after the sidebar, got ${headingInset}px`);
    await page.screenshot({ path: path.join(proof, `${language}-steam-menu-chrome.png`) });
    await frame.locator('#hide-menu').click();
    await assertChromeSlot('.project-title');
    check(`${language}: native mode controls integrate with the project menu or title and stay clear in narrow layouts`);
    const readProjectLayout = () => frame.evaluate(() => {
      const bar = document.querySelector('.toolbar').getBoundingClientRect();
      const actions = document.querySelector('.toolbar-actions').getBoundingClientRect();
      const rightInset = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--studio-window-chrome-right'));
      const input = document.querySelector('#message'), style = getComputedStyle(input);
      const line = parseFloat(style.lineHeight) + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
      const mirror = getComputedStyle(document.querySelector('.mention-highlights'));
      return { rightInset, actionsGap: bar.right - actions.right, rows: input.rows, line, inputHeight: input.getBoundingClientRect().height,
        mirrorPosition: mirror.position, mirrorDisplay: mirror.display };
    });
    const toolsWereOpen = await toggleTools.getAttribute('aria-expanded') === 'true';
    if (toolsWereOpen) { await toggleTools.click(); }
    try {
      const projectLayout = await until(readProjectLayout, value => value.rightInset > 0, 'The collapsed tools toggle did not publish a right inset');
      assert.ok(projectLayout.actionsGap >= projectLayout.rightInset, JSON.stringify(projectLayout));
      assert.equal(projectLayout.rows, 1);
      assert.ok(Math.abs(projectLayout.inputHeight - projectLayout.line) <= 1, JSON.stringify(projectLayout));
      assert.equal(projectLayout.mirrorPosition, 'absolute');
      assert.equal(projectLayout.mirrorDisplay, 'none');
    } finally {
      if (toolsWereOpen) {
        await toggleTools.click();
        await until(partState, state => state.auxiliarybar.visible, 'Tools panel was not restored');
      }
    }
    check(`${language}: project actions reserve the host inset and the empty composer has no mirror in its layout`);
    if (steamChromeOnly) { continue; }
    if (process.env.STEAMHARNESS_UI_FOCUS === 'native-tabs') {
      const native = tool => page.locator(`.studio-steam-editors[data-tool="${tool}"]:visible`);
      const visibleTool = selector => until(async () => {
        for (const candidate of page.frames()) {
          if (!await candidate.locator(selector).isVisible().catch(() => false)) { continue; }
          let current = candidate, visible = true;
          while (current.parentFrame()) {
            if (!await (await current.frameElement()).isVisible()) { visible = false; break; }
            current = current.parentFrame();
          }
          if (visible) { return candidate; }
        }
      }, Boolean, `Native tool did not become visible: ${selector}`);
      const contextMenu = async target => {
        await target.click({ button: 'right' });
        const menu = page.locator('.context-view .monaco-menu');
        await menu.waitFor(); await page.waitForTimeout(180);
        return menu;
      };
      const firstFile = path.join(project, 'first.ts'), secondFile = path.join(project, 'second.ts');
      await writeFile(firstFile, 'export const first = 1;\n'); await writeFile(secondFile, 'export const second = 2;\n');
      await call({ action: 'file', path: firstFile, column: 1, preview: false });
      await call({ action: 'file', path: secondFile, column: 1, preview: false });
      await native('editor').locator('.tab').filter({ hasText: 'second.ts' }).waitFor();
      assert.equal(await page.locator('.studio-steam-instances').count(), 0);
      assert.ok(await native('editor').locator('.tabs-container .tab').count() >= 2);
      await writeFile(path.join(proof, `${language}-native-state.json`), JSON.stringify({ state: await call({ action: 'state' }), tabs: await native('editor').locator('.tab').allTextContents() }, null, 2));
      const firstTab = native('editor').locator('.tab').filter({ hasText: 'first.ts' });
      const secondTab = native('editor').locator('.tab').filter({ hasText: 'second.ts' });
      const menu = await contextMenu(firstTab);
      const items = await menu.innerText();
      // Source builds keep native VS Code NLS in English. Studio menu labels still follow the host locale.
      const coreLabel = (english, chinese) => items.includes('Close Others') ? english : chinese;
      assert.ok(items.includes(coreLabel('Close Others', '关闭其他')), items);
      assert.ok(items.includes(coreLabel('Copy Path', '复制路径')), items);
      assert.ok(!items.includes('Secondary Side Bar'), items);
      await page.screenshot({ path: path.join(proof, `${language}-native-editor-menu.png`) });
      await menu.getByText(coreLabel('Close to the Right', '关闭右侧标签页'), { exact: true }).click();
      await until(() => secondTab.count(), count => count === 0, 'Native Close Right targeted the wrong file');
      assert.equal(await firstTab.count(), 1);
      await contextMenu(firstTab);
      await menu.getByText(coreLabel('Close Others', '关闭其他'), { exact: true }).click();
      const saveDialog = page.locator('.monaco-dialog-box');
      await saveDialog.waitFor(); await page.keyboard.press('Escape'); await saveDialog.waitFor({ state: 'detached' });
      assert.ok((await call({ action: 'state' })).documents.some(document => document.uri === documentUri && document.dirty));
      await contextMenu(firstTab);
      await menu.getByText(coreLabel('Pin', '固定'), { exact: true }).click();
      await until(() => firstTab.getAttribute('class'), value => value.includes('sticky'), 'Native Pin did not pin the right-clicked file');
      await contextMenu(firstTab);
      await menu.getByText(coreLabel('Unpin', '取消固定'), { exact: true }).click();
      await contextMenu(firstTab);
      await menu.getByText(coreLabel('Split Right', '向右拆分'), { exact: true }).click();
      await until(() => native('editor').locator('.editor-group-container').count(), count => count === 2, 'Native Split Right did not split the tool workspace');
      assert.equal(await firstTab.count(), 2);
      await firstTab.last().locator('.tab-actions .action-label').click();
      await until(() => native('editor').locator('.editor-group-container').count(), count => count === 1, 'The empty native split did not close');
      await call({ action: 'file', path: secondFile, column: 1, preview: true });
      assert.equal(await secondTab.locator('.label-name').evaluate(element => getComputedStyle(element).fontStyle), 'italic');
      await secondTab.dblclick();
      await until(() => secondTab.locator('.label-name').evaluate(element => getComputedStyle(element).fontStyle), value => value !== 'italic', 'Double clicking did not keep the native preview open');
      check(`${language}: native file menu targets the right-clicked tab, honors dirty-close cancellation, pins, splits and keeps previews open`);
      await command('studio.internalOpenSteamTool', 'trace');
      await native('trace').locator('.tab').waitFor();
      const original = await visibleTool('#trace-app');
      await native('trace').locator('.editor-actions .codicon-add').click();
      await until(() => native('trace').locator('.tab').count(), count => count === 2, 'The trace instances did not share a native tab group');
      const second = await visibleTool('#trace-app');
      assert.notEqual(second, original);
      await second.locator('[data-mode=calls]').click();
      await second.locator('[data-mode=calls][aria-pressed=true]').waitFor();
      const originalTraceTab = native('trace').locator('.tab').first();
      await originalTraceTab.click();
      assert.ok(await visibleTool('#trace-app') === original, 'Switching back to the first trace tab should reuse its frame');
      const traceLabels = await native('trace').locator('.tab').allTextContents();
      assert.equal(traceLabels.some(label => label.includes('first.ts') || label.includes('second.ts')), false);
      await command('studio.internalOpenSteamTool', 'editor');
      assert.equal(await native('editor').locator('.tab').filter({ hasText: 'first.ts' }).count(), 1);
      assert.equal(await native('editor').locator('.tab').filter({ hasText: 'second.ts' }).count(), 1);
      await contextMenu(page.locator('.studio-steam-tab[data-tab="trace"]'));
      const categoryMenu = await menu.innerText();
      for (const label of language === 'en' ? ['Close', 'Close Others', 'Close All'] : ['关闭', '关闭其他', '全部关闭']) { assert.ok(categoryMenu.includes(label), categoryMenu); }
      assert.equal(categoryMenu.includes('Activity Bar'), false);
      await page.screenshot({ path: path.join(proof, `${language}-tool-category-menu.png`) });
      await page.keyboard.press('Escape');
      check(`${language}: tool categories have useful close actions and native instance tabs stay inside their category`);
      await command('studio.internalOpenSteamTool', 'trace');
      for (const [theme, width] of [['Default Light Modern', 1440], ['Default Dark Modern', 1024]]) {
        await call({ action: 'theme', theme }); await page.setViewportSize({ width, height: 760 });
        await original.locator('#trace-app').click({ trial: true });
        await page.waitForTimeout(200);
        await page.screenshot({ path: path.join(proof, `${language}-native-tool-tabs-${width}.png`) });
      }
      await page.setViewportSize({ width: 1440, height: 960 });
      await command('studio.enterIdeMode'); await command('studio.enterSteamMode');
      if (await toggleTools.getAttribute('aria-expanded') === 'false') await toggleTools.click();
      await until(() => native('trace').locator('.tab').count(), count => count === 2, 'Mode switching lost a native tool tab');
      assert.equal(await originalTraceTab.getAttribute('aria-selected'), 'true');
      const firstRestored = await visibleTool('#trace-app');
      await firstRestored.locator('[data-mode=duration][aria-pressed=true]').waitFor();
      await native('trace').locator('.tab').last().click();
      const secondRestored = await visibleTool('#trace-app');
      assert.notEqual(secondRestored, firstRestored);
      await secondRestored.locator('[data-mode=calls][aria-pressed=true]').waitFor();
      await rm(readyFile, { force: true }); await call({ action: 'reload' });
      bridge = await until(readReady, value => value.port || value.error, 'Reloaded test bridge did not start', 120_000);
      assert.equal(bridge.error, undefined);
      await page.locator('.studio-mode-switcher.steam[aria-busy=false]').waitFor();
      if (await toggleTools.getAttribute('aria-expanded') === 'false') await toggleTools.click();
      await until(() => native('trace').locator('.tab').count(), count => count === 2, 'Reload lost a native tool tab', 120_000);
      await visibleTool('#trace-app');
      await native('trace').locator('.tab').first().click();
      await visibleTool('#trace-app');
      check(`${language}: native tools preserve independent instances and selection across themes, narrow windows, IDE round trips and reload`);
      await command('studio.internalOpenSteamTool', 'assistant');
      await visibleTool('#app');
      await contextMenu(page.locator('.studio-steam-tab[data-tab=assistant]'));
      await menu.getByText(language === 'en' ? 'Close' : '关闭', { exact: true }).click();
      await until(() => page.locator('.studio-steam-tab[data-tab=assistant]').count(), count => count === 0, 'Category Close did not remove its tool');
      await contextMenu(page.locator('.studio-steam-tab[data-tab=trace]'));
      await menu.getByText(language === 'en' ? 'Close Others' : '关闭其他', { exact: true }).click();
      await saveDialog.waitFor(); await page.keyboard.press('Escape'); await saveDialog.waitFor({ state: 'detached' });
      assert.equal(await page.locator('.studio-steam-tab[data-tab=editor]').count(), 1);
      assert.equal(await page.locator('.studio-steam-tab[data-tab=trace]').count(), 1);
      check(`${language}: category Close executes and Close Others stops on a native unsaved-file cancellation`);
      await contextMenu(page.locator('.studio-steam-tab[data-tab=editor]'));
      await menu.getByText(language === 'en' ? 'Close' : '关闭', { exact: true }).click();
      await saveDialog.waitFor();
      await saveDialog.getByRole('button', { name: coreLabel("Don't Save", '不保存'), exact: true }).click();
      await until(() => page.locator('.studio-steam-tab[data-tab=editor]').count(), count => count === 0, 'Discarding the temporary dirty document did not close its category');
      await command('studio.internalOpenSteamTool', 'assistant');
      await contextMenu(page.locator('.studio-steam-tab[data-tab=trace]'));
      await menu.getByText(language === 'en' ? 'Close Others' : '关闭其他', { exact: true }).click();
      await until(() => page.locator('.studio-steam-tab').count(), count => count === 1, 'Category Close Others did not leave only the clicked tool');
      await contextMenu(page.locator('.studio-steam-tab[data-tab=trace]'));
      await menu.getByText(language === 'en' ? 'Close All' : '全部关闭', { exact: true }).click();
      await until(() => page.locator('.studio-steam-tab').count(), count => count === 0, 'Category Close All did not remove every tool');
      await until(partState, state => !state.auxiliarybar.visible, 'Close All did not collapse tools');
      await command('studio.internalOpenSteamTool', 'trace');
      await visibleTool('#trace-app');
      await native('trace').locator('.tab-actions .action-label').click();
      await until(partState, state => !state.auxiliarybar.visible, 'Closing the final instance did not collapse tools');
      assert.equal(await page.locator('.studio-steam-tab').count(), 0);
      check(`${language}: all category close actions execute, and closing the final native child hides the tools`);
      continue;
    }
    if (process.env.STEAMHARNESS_UI_FOCUS === 'native-runtime') {
      const native = tool => page.locator(`.studio-steam-editors[data-tool="${tool}"]:visible`);
      await command('studio.enterIdeMode');
      await command('workbench.action.terminal.killAll');
      await until(async () => (await call({ action: 'state' })).terminals.length, count => count === 0, 'The shell regression must start without existing terminals');
      await command('workbench.action.terminal.new');
      await page.locator('.part.panel .integrated-terminal').waitFor();
      await call({ action: 'terminalInput', text: setTerminalProbe(`native-${language}`) });
      await command('studio.enterSteamMode'); await command('studio.internalOpenSteamTool', 'terminal');
      await native('terminal').locator('.terminal-editor').waitFor();
      await until(() => native('terminal').locator('.tab').count(), count => count === 1, 'The panel terminal did not become a native tool tab');
      await native('terminal').locator('.editor-actions .codicon-plus').click();
      await until(() => native('terminal').locator('.tab').count(), count => count === 2, 'The native terminal add button did not create a new session');
      await native('terminal').locator('.tab.active .tab-actions .action-label').click();
      await until(() => native('terminal').locator('.tab').count(), count => count === 1, 'Closing a terminal child did not end its session');
      await command('studio.internalCloseSteamTab', 'terminal');
      await until(() => page.locator('.studio-steam-tab[data-tab=terminal]').count(), count => count === 0, 'The terminal category reopened during close');
      await page.waitForTimeout(150);
      assert.equal(await page.locator('.studio-steam-tab[data-tab=terminal]').count(), 0);
      await command('workbench.action.terminal.focus');
      await native('terminal').locator('.terminal-editor').waitFor();
      await command('studio.enterIdeMode'); await command('workbench.action.terminal.focus');
      await page.locator('.part.panel .integrated-terminal').waitFor();
      const terminalProbe = path.join(directory, 'native-terminal.txt');
      await call({ action: 'terminalInput', text: writeTerminalProbe(terminalProbe) });
      await until(async () => await exists(terminalProbe) ? readFile(terminalProbe, 'utf8') : undefined, value => value === `native-${language}`, 'Native tool tabs lost the existing shell session');
      await command('workbench.action.terminal.killAll');
      check(`${language}: native terminal children create and end sessions while category close and IDE round trips retain the original shell`);
      await command('studio.enterSteamMode');
      const browserUrl = 'https://steam-browser.example.test/';
      await context.route(url => url.origin === new URL(browserUrl).origin, route => route.fulfill({ contentType: 'text/html', body: '<input id="browser-tool-probe" value="Browser tool">' }));
      const browserFrame = () => until(async () => {
        for (const candidate of page.frames()) {
          if (!await candidate.locator('#browser-tool-probe').isVisible().catch(() => false)) { continue; }
          let current = candidate, visible = true;
          while (current.parentFrame()) {
            if (!await (await current.frameElement()).isVisible()) { visible = false; break; }
            current = current.parentFrame();
          }
          if (visible) { return candidate; }
        }
      }, Boolean, 'The browser tool did not load its page');
      const openingBrowser = command('studio.internalOpenSteamTool', 'browser');
      const urlPicker = page.locator('.quick-input-widget input'); await urlPicker.fill(browserUrl); await urlPicker.press('Enter');
      await openingBrowser;
      const first = await browserFrame(); await first.locator('#browser-tool-probe').fill('First browser state');
      await native('browser').locator('.editor-actions .codicon-add').click();
      await urlPicker.fill(`${browserUrl}second`); await urlPicker.press('Enter');
      await until(() => native('browser').locator('.tab').count(), count => count === 2, 'The browser add button reused its existing page');
      const second = await browserFrame(); assert.notEqual(first, second);
      await second.locator('#browser-tool-probe').fill('Second browser state');
      await native('browser').locator('.tab').first().click();
      assert.equal(await first.locator('#browser-tool-probe').inputValue(), 'First browser state');
      await native('browser').locator('.tab').last().click();
      assert.equal(await second.locator('#browser-tool-probe').inputValue(), 'Second browser state');
      await native('browser').locator('.tab.active .tab-actions .action-label').click();
      await first.locator('#browser-tool-probe').click({ trial: true });
      assert.equal(await native('browser').locator('.tab').count(), 1);
      check(`${language}: native browser tabs create independent pages, retain input and close independently`);
      continue;
    }
    if (process.env.STEAMHARNESS_UI_FOCUS === 'mode-motion') {
      await frame.locator('#message').fill(`Retain this draft ${language}`);
      await page.evaluate(() => {
        const button = document.querySelector('.studio-mode-toggle');
        window.modeControlSamples = [];
        window.monitorModeControl = true;
        const sample = () => {
          window.modeControlSamples.push({ visible: button.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
            same: button === document.querySelector('.studio-mode-toggle') });
          if (window.monitorModeControl) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });
      const assertControl = async active => {
        assert.equal(await page.locator('.studio-mode-changing-layout').count(), 0, 'A finished switch must release its layout mask');
        assert.equal(await steam.getAttribute('aria-pressed'), String(active));
        assert.equal(await ide.getAttribute('aria-pressed'), String(!active));
        assert.equal(await steam.getAttribute('aria-label'), language === 'en' ? 'Switch to Steam Mode' : '切换到 Steam 模式');
        assert.equal(await ide.getAttribute('aria-label'), language === 'en' ? 'Switch to IDE Mode' : '切换到 IDE 模式');
        const geometry = await page.locator('.studio-mode-switcher').evaluate(element => {
          const rect = element.getBoundingClientRect();
          const [first, second] = [...element.querySelectorAll('button')].map(button => button.getBoundingClientRect());
          return { width: rect.width, left: rect.left, right: rect.right, separate: first.width > 0 && first.right <= second.left && second.width > 0 };
        });
        assert.ok(geometry.separate && geometry.left >= 0 && geometry.right <= 800, JSON.stringify(geometry));
      };
      for (const theme of ['Default Dark Modern', 'Default Light Modern']) {
        assert.equal(await call({ action: 'theme', theme }), theme);
        await page.locator(`.monaco-workbench.${theme.includes('Dark') ? 'vs-dark' : 'vs'}`).waitFor();
        for (const active of [false, true, false, true]) {
          await (active ? steam : ide).click();
          await until(() => page.locator('.studio-mode-switcher').getAttribute('aria-busy'), value => value === 'false', 'Mode animation did not finish');
          await assertControl(active);
          if (active) assert.equal(await frame.locator('#message').inputValue(), `Retain this draft ${language}`);
          await page.screenshot({ path: path.join(proof, `${language}-${theme.includes('Dark') ? 'dark' : 'light'}-${active ? 'steam' : 'ide'}.png`) });
        }
      }
      await command('studio.enterIdeMode');
      const transitions = await page.evaluate(() => window.studioModeTransitions);
      for (const distance of ['translateX(32px)', 'translateX(-32px)']) {
        assert.ok(transitions.some(effect => effect.frames[0].transform === distance && effect.frames[0].opacity === 0));
      }
      for (const part of ['titlebar', 'statusbar', 'sidebar', 'activitybar', 'webview-overlay-content']) {
        if (before[part]?.visible === false) continue;
        assert.ok(transitions.some(effect => effect.part.includes(part) && effect.frames[1].opacity === 0), `${part} must exit before it is hidden`);
      }
      await writeFile(path.join(proof, `${language}-transitions.json`), JSON.stringify(transitions, null, 2));
      const samples = await page.evaluate(() => { window.monitorModeControl = false; return window.modeControlSamples; });
      assert.ok(samples.length > 30); assert.ok(samples.every(sample => sample.visible && sample.same), JSON.stringify(samples));
      check(`${language}: the compact switch keeps its live control visible during every frame and animates both directions, including webviews and outgoing chrome`);
      await page.setViewportSize({ width: 800, height: 700 });
      await assertControl(false);
      const assertReversal = async active => {
        await page.evaluate(() => {
          window.modeChanges = [];
          window.modeObserver = new MutationObserver(records => {
            for (const record of records) window.modeChanges.push(record.oldValue.split(' ').includes('studio-steam-mode'));
          });
          window.modeObserver.observe(document.querySelector('.monaco-workbench'), { attributes: true, attributeFilter: ['class'], attributeOldValue: true });
        });
        const switching = command(active ? 'studio.enterIdeMode' : 'studio.enterSteamMode');
        await page.waitForFunction(() => document.querySelector('.studio-mode-switcher').getAttribute('aria-busy') === 'true');
        await page.waitForTimeout(20);
        const reverting = command(active ? 'studio.enterSteamMode' : 'studio.enterIdeMode');
        await Promise.all([switching, reverting]); await assertControl(active);
        const modes = await page.evaluate(() => { window.modeObserver.disconnect(); return window.modeChanges; });
        assert.ok(modes.every(mode => mode === active), 'A cancelled exit must not briefly enter the obsolete layout');
      };
      await assertReversal(false);
      await command('studio.enterSteamMode'); await assertControl(true);
      await assertReversal(true);
      assert.equal(await frame.locator('#message').inputValue(), `Retain this draft ${language}`);
      check(`${language}: narrow layouts and rapid reversals preserve the latest mode and the project draft`);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const count = await page.evaluate(() => window.studioModeTransitions.length);
      await command('studio.enterIdeMode'); await command('studio.enterSteamMode');
      assert.equal(await page.evaluate(() => window.studioModeTransitions.length), count);
      check(`${language}: reduced motion changes modes without workspace animations`);
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.locator('.monaco-workbench.monaco-enable-motion').waitFor();
      assert.equal(await call({ action: 'configure', key: 'workbench.reduceMotion', value: 'on' }), 'on');
      await page.locator('.monaco-workbench.monaco-reduce-motion').waitFor();
      await command('studio.enterIdeMode'); await command('studio.enterSteamMode');
      assert.equal(await page.evaluate(() => window.studioModeTransitions.length), count);
      check(`${language}: the workbench reduced-motion setting also skips the switch effects`);
      continue;
    }
    if (process.env.STEAMHARNESS_UI_FOCUS !== 'new-tool-content') {
      await frame.locator('#message').fill(`mode-persistence-${language}`); await frame.locator('#send').press('Enter');
      await frame.locator('#app[data-run-state=idle]').waitFor();
      await until(() => frame.locator('.message.assistant').count(), value => value > 0, 'Local project did not produce a result');
      await frame.locator('#project-info').click();
      await frame.locator('dialog[open]').waitFor();
      await until(() => page.locator('.studio-project-drag-region').count(), count => count === 0, 'Modal dialogs must suspend native project dragging');
      await page.keyboard.press('Escape');
      await frame.locator('dialog[open]').waitFor({ state: 'detached' });
      await assertDragRegions();
      check(`${language}: project header drag regions exclude controls and text, follow menu layout and suspend for dialogs`);
    }
    if (process.env.STEAMHARNESS_UI_FOCUS === 'new-tool-content') {
      const instances = page.locator('.studio-steam-editors[data-tool=assistant]:visible .tabs-container');
      const newAssistant = () => page.locator('.studio-steam-editors[data-tool=assistant]:visible .editor-actions .codicon-add').click();
      const originalTab = instances.locator('.tab:not([data-resource-name])');
      const assistantFrame = () => until(async () => {
        for (const candidate of page.frames()) {
          if (!await candidate.locator('body[data-surface=assistant] #message').count().catch(() => 0)) { continue; }
          let current = candidate, visible = true;
          while (current.parentFrame()) {
            if (!await (await current.frameElement()).isVisible()) { visible = false; break; }
            current = current.parentFrame();
          }
          if (visible) return candidate;
        }
      }, Boolean, 'Assistant did not become visible', 90_000);
      await command('studio.internalOpenSteamTool', 'assistant');
      const original = await assistantFrame();
      await original.locator('#message').fill('slow'); await original.locator('#send').press('Enter');
      await original.locator('#app[data-run-state=running]').waitFor();
      await original.locator('#message').fill('Original next turn');
      await newAssistant();
      await until(() => instances.locator('.tab').count(), count => count === 2, 'New Assistant tab was not created');
      const secondLabel = await instances.locator('.tab.active .label-name').innerText();
      const secondTab = instances.locator('.tab').filter({ hasText: secondLabel });
      const second = await assistantFrame();
      assert.notEqual(second, original);
      await second.locator('#app[data-run-state=idle]').waitFor();
      assert.equal(await second.locator('.message').count(), 0); assert.equal(await second.locator('#message').inputValue(), '');
      await second.locator('#message').fill('Second tab draft');
      await originalTab.click();
      assert.equal(await original.locator('#app').getAttribute('data-run-state'), 'running');
      assert.equal(await original.locator('#message').inputValue(), 'Original next turn');
      await newAssistant();
      await until(() => instances.locator('.tab').count(), count => count === 3, 'Third Assistant tab was not created');
      const third = await assistantFrame();
      await third.locator('#app[data-run-state=idle]').waitFor();
      assert.equal(await third.locator('.message').count(), 0); assert.equal(await third.locator('#message').inputValue(), '');
      assert.notEqual(new URL(third.url()).searchParams.get('conversationId'), new URL(second.url()).searchParams.get('conversationId'));
      await page.screenshot({ path: path.join(proof, `${language}-new-assistant.png`) });
      await instances.locator('.tab.active .tab-actions .action-label').click();
      await secondTab.click();
      assert.equal(await second.locator('#message').inputValue(), 'Second tab draft');
      await second.locator('#send').press('Enter'); await second.locator('#app[data-run-state=idle]').waitFor();
      await until(() => second.locator('.message.assistant').allTextContents(), values => values.join('').includes('Second tab draft'), 'Second Assistant did not run independently');
      await second.locator('#message').fill('Second next turn');
      await originalTab.click();
      assert.equal(await original.locator('#app').getAttribute('data-run-state'), 'running');
      assert.equal(await original.locator('#message').inputValue(), 'Original next turn');
      check(`${language}: repeated child-tab additions open distinct blank conversations while the original keeps running and each tab retains its draft`);
      await original.locator('#message').fill(''); await original.locator('#send').press('Enter');
      await original.locator('#app[data-run-state=idle]').waitFor(); await original.locator('#message').fill('Original next turn');
      // Switch before reloading so the two restored selections cannot both
      // accidentally pass by opening the shared last-selected conversation.
      await secondTab.click();
      await page.waitForTimeout(500);
      await rm(readyFile, { force: true }); await call({ action: 'reload' });
      bridge = await until(readReady, value => value.port || value.error, 'Reloaded test bridge did not start', 120_000);
      await until(() => instances.locator('.tab').count(), count => count === 2, 'Assistant tabs did not restore', 120_000);
      const restoredSecond = await assistantFrame();
      assert.equal(await restoredSecond.locator('#message').inputValue(), 'Second next turn');
      assert.ok((await restoredSecond.locator('.message.assistant').allTextContents()).join('').includes('Second tab draft'));
      await originalTab.click();
      const restoredOriginal = await assistantFrame();
      assert.equal(await restoredOriginal.locator('#message').inputValue(), 'Original next turn');
      assert.ok((await restoredOriginal.locator('.message.user').allTextContents()).join('').includes('slow'));
      assert.equal((await restoredOriginal.locator('.message.user').allTextContents()).join('').includes('Second tab draft'), false);
      check(`${language}: workbench reload restores both Assistant tabs to their own conversations and drafts`);
      continue;
    }
    if (process.env.STEAMHARNESS_UI_FOCUS === 'tools-width') {
      const toggleWidth = async expected => {
        await toggleTools.click(); await until(partState, state => !state.auxiliarybar.visible, 'Tools did not collapse');
        await toggleTools.click(); await until(partState, state => state.auxiliarybar.visible, 'Tools did not reopen');
        await assertToolsWidth(expected);
      };
      await resizeTools(600); await toggleWidth(600);
      await page.setViewportSize({ width: 800, height: 960 }); await assertToolsWidth(480);
      await toggleTools.click(); await until(partState, state => !state.auxiliarybar.visible, 'Narrow tools did not collapse');
      await page.setViewportSize({ width: 1440, height: 960 });
      await toggleTools.click(); await assertToolsWidth(600);
      check(`${language}: the actual outer divider saves its width across hiding and temporary window constraints`);
      for (const tool of ['assistant', 'trace', 'terminal']) {
        await command('studio.internalOpenSteamTool', tool); await assertToolsWidth(600);
      }
      const widthFile = path.join(project, 'width-check.txt'); await writeFile(widthFile, 'Tools width regression.');
      await call({ action: 'file', path: widthFile, column: 1 }); await assertToolsWidth(600);
      assert.equal(frame.isDetached(), false);
      await command('studio.enterIdeMode');
      const restored = await partState();
      for (const part of Object.keys(before)) {
        assert.equal(restored[part].visible, before[part].visible, part);
        if (before[part].visible) { assert.ok(Math.abs(restored[part].width - before[part].width) < 2, part); }
      }
      await command('studio.enterSteamMode'); await command('studio.openSteamTools'); await assertToolsWidth(600);
      await toggleTools.click(); await until(partState, state => !state.auxiliarybar.visible, 'Tools did not collapse before leaving Steam');
      await command('studio.enterIdeMode'); await command('studio.enterSteamMode'); await command('studio.openSteamTools'); await assertToolsWidth(600);
      check(`${language}: opening tools and files or switching modes preserves both the Steam preference and the separate IDE layout`);
      for (const [preferred, narrow, hidden] of [[630, false, false], [700, true, true]]) {
        await resizeTools(preferred);
        if (narrow) { await page.setViewportSize({ width: 800, height: 960 }); await assertToolsWidth(480); }
        if (hidden) { await toggleTools.click(); await until(partState, state => !state.auxiliarybar.visible, 'Tools did not hide before reload'); }
        await rm(readyFile, { force: true });
        const reloaded = page.waitForEvent('domcontentloaded', { timeout: 60_000 });
        await call({ action: 'reload' }); await reloaded;
        bridge = await until(readReady, value => value.port || value.error, 'Extension restart timed out', 120_000);
        assert.equal(bridge.error, undefined);
        await until(() => steam.getAttribute('aria-pressed').catch(() => undefined), value => value === 'true', 'Steam was not restored', 120_000);
        await command('studio.openSteamTools'); await assertToolsWidth(narrow ? 480 : preferred);
        if (narrow) { await page.setViewportSize({ width: 1440, height: 960 }); await assertToolsWidth(preferred); }
        await toggleWidth(preferred);
      }
      await page.screenshot({ path: path.join(proof, `${language}-tools-width.png`) });
      check(`${language}: reload directly from Steam restores the last dragged width even with tools hidden in a narrow window`);
      continue;
    }
    const assertDialogFits = async dialog => {
      await dialog.waitFor();
      const offset = await (await frame.frameElement()).boundingBox();
      const chrome = await page.locator('.studio-steam-window-chrome').boundingBox();
      const bounds = await dialog.boundingBox(), header = await dialog.locator(':scope > header').boundingBox();
      const viewport = await frame.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      assert.ok(bounds.y >= chrome.y + chrome.height + 8 - 1, JSON.stringify({ bounds, chrome }));
      assert.ok(bounds.x >= offset.x && bounds.x + bounds.width <= offset.x + viewport.width + 1, JSON.stringify({ bounds, offset, viewport }));
      assert.ok(bounds.y + bounds.height <= offset.y + viewport.height - 8 + 1, JSON.stringify({ bounds, offset, viewport }));
      assert.ok(header.y >= bounds.y && header.y + header.height <= bounds.y + bounds.height);
      assert.equal(await dialog.evaluate(element => element.scrollTop), 0, 'The dialog header must stay fixed while its body scrolls');
      await dialog.locator(':scope > header > button').last().click({ trial: true });
      const footer = dialog.locator('.configuration-footer:visible').last();
      if (await footer.count()) {
        const rect = await footer.boundingBox();
        assert.ok(rect.y >= bounds.y + header.height && rect.y + rect.height <= bounds.y + bounds.height, JSON.stringify({ rect, bounds }));
        await footer.locator('button:enabled').first().click({ trial: true });
      }
    };
    const projectInformation = frame.locator('dialog.project-information-dialog');
    const configurations = projectInformation.locator('#project-configurations-dialog');
    const closeDialog = async dialog => { await dialog.locator(':scope > header > button').last().click(); await dialog.waitFor({ state: 'hidden' }); };
    for (const viewport of [{ width: 1440, height: 960 }, { width: 1100, height: 600 }, { width: 800, height: 360 }, { width: 1440, height: 320 }]) {
      await page.setViewportSize(viewport);
      for (const toolsVisible of [true, false]) {
        if ((await toggleTools.getAttribute('aria-expanded') === 'true') !== toolsVisible) { await toggleTools.click(); }
        for (const menuOpen of [false, true]) {
          if ((await frame.locator('#hide-menu').isVisible()) !== menuOpen) { await frame.locator(menuOpen ? '#menu-toggle' : '#hide-menu').click(); }
          await frame.locator('#project-info').click();
          await projectInformation.getByRole('tab', { name: language === 'en' ? 'Project configurations' : '项目配置', exact: true }).click();
          await configurations.locator('li[data-active="true"] .configuration-profile-link').click();
          await until(() => configurations.locator('label[for^="configuration-field-field_"]').count(),
            count => count === scrollFixtureFields.length, 'Project configuration fields did not load');
          await assertDialogFits(projectInformation);
          const body = configurations.locator(':scope > .dialog-body:visible');
          assert.ok(await body.evaluate(element => element.scrollHeight > element.clientHeight));
          await body.evaluate(element => { element.scrollTop = element.scrollHeight; });
          await assertDialogFits(projectInformation);
          if (viewport.height === 320 && toolsVisible && !menuOpen) { await page.screenshot({ path: path.join(proof, `${language}-steam-dialog-safe-area.png`) }); }
          const lastField = await configurations.locator('.configuration-field').last().boundingBox(), bodyRect = await body.boundingBox();
          assert.ok(lastField.y + lastField.height <= bodyRect.y + bodyRect.height + 1);
          await body.evaluate(element => { element.scrollTop = 0; });
          await configurations.locator('.configuration-add-field').click();
          const fieldEditor = frame.locator('.configuration-field-editor');
          await assertDialogFits(fieldEditor);
          await fieldEditor.locator('.dialog-body').evaluate(element => { element.scrollTop = element.scrollHeight; });
          await assertDialogFits(fieldEditor); await closeDialog(fieldEditor);
          await configurations.getByRole('button', { name: language === 'en' ? 'Configuration actions' : '配置操作', exact: true }).click();
          await configurations.getByRole('menuitem', { name: language === 'en' ? 'Rename' : '重命名', exact: true }).click();
          const rename = frame.locator('.action-dialog'); await assertDialogFits(rename); await closeDialog(rename);
          await closeDialog(projectInformation);
        }
      }
      await frame.locator('#project-info').click();
      await assertDialogFits(projectInformation);
      await projectInformation.locator('button[data-tab=tools]').click();
      await projectInformation.locator('[data-section=tools]:visible').waitFor();
      await assertDialogFits(projectInformation);
      await closeDialog(projectInformation);
    }
    check(`${language}: configurations, nested field editors, rename, information and permissions clear window controls with menus and tools open or closed at short and narrow sizes`);
    await page.setViewportSize({ width: 1440, height: 960 });
    if (await toggleTools.getAttribute('aria-expanded') !== 'true') { await toggleTools.click(); }
    if (await frame.locator('#hide-menu').isVisible()) { await frame.locator('#hide-menu').click(); }
    await page.setViewportSize({ width: 960, height: 960 });
    await frame.locator('#menu-toggle').click();
    await assertChromeSlot('.project-title');
    await page.setViewportSize({ width: 1440, height: 960 });
    await assertChromeSlot('#project-menu');
    await frame.locator('#hide-menu').click();
    const resultUrl = frame.url();
    const mainGroups = () => page.locator('.part.editor:not(.studio-steam-editors) .editor-group-container').count();
    const initialGroups = await mainGroups();
    for (const action of ['splitEditorRight', 'splitEditorDown', 'newGroupRight', 'newGroupBelow',
      'editorLayoutTwoColumns', 'editorLayoutTwoRows', 'moveEditorToNextGroup', 'splitEditorToLastGroup', 'joinAllGroups']) {
      await command('workbench.action.focusFirstEditorGroup');
      await command(`workbench.action.${action}`);
      assert.equal(await mainGroups(), initialGroups, `Steam project must not create a split: ${action}`);
      assert.equal(frame.isDetached(), false);
    }
    check(`${language}: split, new group, layout, move, copy and join commands preserve the runtime surface`);
    const toolSelectors = { assistant: '#app', trace: '#trace-app' };
    const visibleToolFrame = selector => until(async () => {
      for (const candidate of page.frames()) {
        if (candidate === frame || !await candidate.locator(selector).count().catch(() => 0)) { continue; }
        let current = candidate, visible = true;
        while (current.parentFrame()) {
          if (!await (await current.frameElement()).isVisible()) { visible = false; break; }
          current = current.parentFrame();
        }
        if (visible) { return candidate; }
      }
    }, Boolean, `Tool view did not open: ${selector}`);
    const assertAssistantFits = async (assistant, instance) => {
      const message = assistant.locator('#message');
      const draft = await message.inputValue();
      for (const text of ['', Array.from({ length: 30 }, (_, index) => `Draft line ${index}`).join('\n')]) {
        await message.fill(text);
        for (const [width, height] of [[1440, 960], [1440, 760], [1440, 600], [1440, 480], [1440, 360], [1440, 280], [1000, 480], [800, 360]]) {
          await page.setViewportSize({ width, height });
          // Nested cross-origin frames receive their viewport after the host layout.
          await until(async () => {
            const tools = await page.locator('.part.auxiliarybar').boundingBox();
            const app = await assistant.locator('#app').boundingBox();
            return Math.abs(app.y + await assistant.evaluate(() => innerHeight) - tools.y - tools.height) < 1;
          }, Boolean, `Assistant viewport did not follow the tools: ${instance} at ${height}`);
          const geometry = await assistant.evaluate(() => ({ viewport: innerHeight,
            composer: document.querySelector('.composer-area').getBoundingClientRect().toJSON(),
            input: document.querySelector('#message').getBoundingClientRect().toJSON(),
          }));
          assert.ok(geometry.composer.bottom <= geometry.viewport + 1, JSON.stringify({ instance, height, geometry }));
          assert.ok(geometry.input.height >= 24 && geometry.input.bottom <= geometry.viewport + 1, JSON.stringify({ instance, height, geometry }));
          assert.ok(await assistant.locator('#send').evaluate(button => {
            const rect = button.getBoundingClientRect();
            return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.bottom - 2));
          }), `Assistant send button is clipped: ${instance} at ${height}`);
          assert.equal(await message.inputValue(), text);
        }
      }
      await page.screenshot({ path: path.join(proof, `${language}-assistant-${instance}-short.png`) });
      await message.fill(draft);
      await page.setViewportSize({ width: 1440, height: 960 });
      check(`${language}: ${instance} Assistant keeps the input and Send visible across eight window sizes with empty and multiline drafts`);
    };
    await command('studio.openSteamTools');
    assert.equal(await page.locator('.studio-steam-tool[data-tool="versions"]').count(), 0);
    for (const tool of [...Object.keys(toolSelectors), 'terminal']) {
      await command('studio.openSteamTools'); await page.locator(`.studio-steam-tool[data-tool="${tool}"]`).click();
      if (tool === 'terminal') {
        const terminal = page.locator('.studio-steam-editors[data-tool=terminal]:visible .terminal-editor').first();
        await terminal.waitFor();
        const rect = await terminal.boundingBox(); assert.ok(rect.x >= toolsGeometry.x && rect.width > 100);
        assert.equal(await page.locator('.studio-steam-tab[data-tab=terminal] .studio-steam-tab-select').innerText(), language === 'en' ? 'Terminal' : '终端');
        assert.equal((await partState()).panel.visible, false);
        continue;
      }
      const toolFrame = await visibleToolFrame(toolSelectors[tool]);
      if (tool === 'assistant') { await assertAssistantFits(toolFrame, 'default'); }
      assert.equal((await partState()).panel.visible, false);
    }
    check(`${language}: the Studio tools including the native terminal open in the right sidebar`);

    const tabList = page.locator('.studio-steam-tab-list');
    const toolTabs = tabList.locator('.studio-steam-tab:not([data-tab^="editor:"])');
    const expectedToolTabs = 4;
    assert.equal(await toolTabs.count(), expectedToolTabs);
    await page.locator('.studio-steam-tab[data-tab=assistant] .studio-steam-tab-select').click();
    await page.locator('.studio-steam-tab[data-tab=trace] .studio-steam-tab-close').click();
    assert.equal(await toolTabs.count(), expectedToolTabs - 1);
    await page.locator('.studio-steam-add-tab').click();
    // Native menus suppress mouse-up for their first 100ms to avoid accidental selections.
    await page.waitForTimeout(150);
    await page.locator('.context-view').getByText(language === 'en' ? 'Run Trace' : '运行追踪', { exact: true }).click();
    await until(() => toolTabs.count(), value => value === expectedToolTabs, 'Add menu did not restore the closed tool tab');
    await command('studio.internalOpenSteamTool', 'trace');
    assert.equal(await toolTabs.count(), expectedToolTabs);
    check(`${language}: tools use dynamic closable tabs and the add menu reopens tools without duplicate tabs`);

    const instanceList = page.locator('.studio-steam-editors:visible .tabs-container');
    const newInstanceButton = page.locator('.studio-steam-editors:visible .editor-group-container.active .editor-actions .codicon-add');
    for (const tool of Object.keys(toolSelectors)) {
      await command('studio.internalOpenSteamTool', tool);
      const original = await visibleToolFrame(toolSelectors[tool]);
      await newInstanceButton.click();
      await until(() => instanceList.locator('.tab').count(), value => value === 2, `Missing second ${tool} instance`);
      const created = await visibleToolFrame(toolSelectors[tool]); assert.notEqual(created, original);
      if (tool === 'assistant') { await assertAssistantFits(created, 'new'); }
      const createdTab = instanceList.locator('.tab').nth(1);
      assert.equal(await tabList.locator(`.studio-steam-tab[data-tab=${tool}]`).count(), 1);
      await instanceList.locator('.tab').first().click();
      assert.equal(await visibleToolFrame(toolSelectors[tool]), original);
      await createdTab.click();
      assert.equal(await visibleToolFrame(toolSelectors[tool]), created);
      const row = await instanceList.boundingBox();
      const primary = await page.locator('.studio-steam-tabs').boundingBox();
      assert.ok(row.y >= primary.y + primary.height - 1);
      await createdTab.locator('.tab-actions .action-label').click();
      await until(() => instanceList.locator('.tab').count(), value => value === 1, `${tool} instance did not close`);
      assert.equal(await page.locator('.studio-steam-tab.active').getAttribute('data-tab'), tool);
      assert.equal(frame.isDetached(), false);
      assert.ok((await call({ action: 'state' })).groups.find(group => group.column === 1).tabs.some(tab => tab.active && tab.viewType?.endsWith('studio.project')));
    }
    await command('studio.internalOpenSteamTool', 'trace');
    check(`${language}: each available tool view creates independent child tabs with working selection and close`);

    const savedTabLabels = await tabList.locator('[role=tab]').allTextContents();
    const assertToolsToggle = async () => {
      const width = await toolsWidth();
      await toggleTools.click();
      await until(partState, state => !state.auxiliarybar.visible, 'Tools did not collapse');
      assert.equal(await toggleTools.getAttribute('aria-expanded'), 'false');
      assert.equal(await toggleTools.getAttribute('aria-label'), language === 'en' ? 'Show Tools' : '显示工具区');
      assert.ok((await page.locator('.part.editor:not(.studio-steam-editors)').boundingBox()).width > geometry.width);
      assert.equal(frame.isDetached(), false); assert.equal(frame.url(), resultUrl);
      await until(() => frame.locator('#app').evaluate(app => Number.parseFloat(getComputedStyle(app).getPropertyValue('--studio-window-chrome-right'))), value => value > 0, 'Hidden tool controls were not reserved by the project header');
      await toggleTools.click();
      await until(partState, state => state.auxiliarybar.visible, 'Tools did not expand');
      assert.equal(await toggleTools.getAttribute('aria-expanded'), 'true');
      await assertToolsWidth(width);
    };
    await assertToolsToggle();
    assert.deepEqual(await tabList.locator('[role=tab]').allTextContents(), savedTabLabels);
    assert.equal(await page.locator('.studio-steam-tab.active').getAttribute('data-tab'), 'trace');
    check(`${language}: the trailing toggle hides and restores tools without losing tabs, the selected tool or the live runtime`);

    const tabStyle = await tabList.locator('.studio-steam-tab.active').evaluate(element => {
      const style = getComputedStyle(element);
      return { underline: parseFloat(style.borderBottomWidth), color: style.borderBottomColor,
        selected: element.querySelector('[role=tab]').getAttribute('aria-selected'), height: element.getBoundingClientRect().height };
    });
    assert.ok(tabStyle.underline >= 2 && tabStyle.color !== 'rgba(0, 0, 0, 0)' && tabStyle.selected === 'true' && tabStyle.height >= 44, JSON.stringify(tabStyle));
    const headerSpace = await page.locator('.part.auxiliarybar > .title').evaluate(element => ({
      width: element.clientWidth, tabs: element.querySelector('.studio-steam-tabs').getBoundingClientRect().width,
      actions: element.querySelector('.title-actions').getBoundingClientRect().width,
      controls: element.querySelector('.studio-steam-tools-chrome').getBoundingClientRect().width,
    }));
    assert.ok(headerSpace.tabs + headerSpace.actions + headerSpace.controls >= headerSpace.width - 24, JSON.stringify(headerSpace));
    const tabIds = await tabList.locator('.studio-steam-tab').evaluateAll(elements => elements.map(element => element.dataset.tab));
    for (const width of [1024, 800]) {
      await page.setViewportSize({ width, height: 960 });
      const labels = await tabList.locator('[role=tab]').evaluateAll(elements => elements.map(button => {
        const label = button.querySelector('.studio-steam-tab-label');
        return { active: button.getAttribute('aria-selected') === 'true', name: button.getAttribute('aria-label'),
          width: label.clientWidth, scroll: label.scrollWidth, overflow: getComputedStyle(label).textOverflow };
      }));
      assert.ok(labels.length > 1 && labels.every(label => label.name && (!label.active || label.width > 0)
        && (label.scroll <= label.width || label.overflow === 'ellipsis')), JSON.stringify(labels));
      await until(() => page.locator('.part.auxiliarybar').evaluate(sidebar => {
        const add = sidebar.querySelector('.studio-steam-add-tab').getBoundingClientRect();
        const chrome = sidebar.querySelector('.studio-steam-tools-chrome').getBoundingClientRect();
        const rect = sidebar.getBoundingClientRect();
        return { left: rect.left, right: rect.right, addLeft: add.left, addRight: add.right, chromeLeft: chrome.left, width: innerWidth };
      }), rect => Math.abs(rect.right - rect.width) < 1 && rect.addLeft >= rect.left && rect.addRight <= rect.chromeLeft + 1, 'Native tool controls must remain after the add button while the workbench resizes');
      await tabList.locator('.studio-steam-tab.active [role=tab]').press('End');
      await until(() => page.locator('.studio-steam-tab.active').getAttribute('data-tab'), value => value === tabIds.at(-1), 'Keyboard navigation did not reach the last tab');
      await tabList.locator('.studio-steam-tab.active [role=tab]').press('Home');
      await until(() => page.locator('.studio-steam-tab.active').getAttribute('data-tab'), value => value === tabIds[0], 'Keyboard navigation did not return to the first tab');
    }
    await page.setViewportSize({ width: 1440, height: 960 });
    await command('studio.internalOpenSteamTool', 'trace');
    await page.screenshot({ path: path.join(proof, `${language}-tool-tabs.png`) });
    check(`${language}: tool tabs retain the active underline, accessible names, add button and keyboard navigation`);

    const projectGroupBefore = (await call({ action: 'state' })).groups.find(group => group.column === 1);
    assert.ok(projectGroupBefore.tabs.some(tab => tab.active && tab.viewType?.endsWith('studio.project')));
    const assertProjectKept = async () => {
      const state = await call({ action: 'state' });
      assert.deepEqual(state.groups.find(group => group.column === 1).tabs, projectGroupBefore.tabs);
      assert.equal(frame.isDetached(), false); assert.equal(frame.url(), resultUrl);
      assert.ok((await frame.locator('.message.assistant').allTextContents()).join('').includes(`mode-persistence-${language}`));
      assert.equal(await page.locator('.studio-steam-editors:visible').isVisible(), true);
      await until(() => page.locator('.studio-steam-editors:visible').evaluate(element => {
        const rect = element.getBoundingClientRect(), parent = element.parentElement.getBoundingClientRect();
        return getComputedStyle(element).position === 'absolute' && rect.width >= 120 && rect.height > 300
          && Math.abs(rect.width - parent.width) <= 1 && Math.abs(rect.height - parent.height) <= 1
          && rect.left >= parent.left && rect.right <= parent.right + 1
          && rect.top >= parent.top && rect.bottom <= parent.bottom + 1;
      }), Boolean, 'The tool editor must fill the visible right workspace below its tabs');
      return state;
    };
    const toolsFile = path.join(project, 'tools-only.txt'); await writeFile(toolsFile, 'Opened explicitly in the first editor column.');
    const toolsFileUri = await call({ action: 'file', path: toolsFile, column: 1 });
    const fileState = await assertProjectKept();
    await page.locator('.studio-steam-editors:visible .view-line').first().click({ trial: true });
    assert.ok(fileState.groups.filter(group => group.column !== 1).some(group => group.tabs.some(tab => tab.uri === toolsFileUri)));
    const toolsGroups = () => page.locator('.studio-steam-editors:visible .editor-group-container').count();
    const fileTabs = instanceList.locator('.tab').filter({ hasText: 'tools-only.txt' });
    const editorTab = tabList.locator('.studio-steam-tab[data-tab=editor]');
    assert.equal(await editorTab.count(), 1);
    assert.equal(await editorTab.getByRole('tab').innerText(), language === 'en' ? 'Editor' : '编辑器');
    const codeSidebar = page.locator('.studio-steam-code-sidebar .part.sidebar');
    if (!await codeSidebar.isVisible()) await page.locator('.studio-steam-toggle-files').click();
    await codeSidebar.waitFor();
    await until(async () => {
      const sidebar = await codeSidebar.boundingBox(), editor = await page.locator('.studio-steam-editors:visible').boundingBox();
      return sidebar && editor && sidebar.x >= editor.x + editor.width - 1 && sidebar.width >= 140 && sidebar.height > 600;
    }, Boolean, 'Native Explorer must sit to the right of the code editor inside the tool workspace');
    assert.ok(await codeSidebar.locator('.composite-bar-container .action-item').count() > 0);
    const divider = page.locator('.studio-steam-editor-workspace > .monaco-split-view2 > .sash-container .monaco-sash.vertical');
    const dividerRect = await divider.boundingBox(), originalSidebar = await codeSidebar.boundingBox();
    await page.mouse.move(dividerRect.x + dividerRect.width / 2, dividerRect.y + dividerRect.height / 2);
    await page.mouse.down(); await page.mouse.move(dividerRect.x - 40, dividerRect.y + dividerRect.height / 2, { steps: 8 }); await page.mouse.up();
    await until(() => codeSidebar.boundingBox(), rect => rect.width > originalSidebar.width + 30, 'The native sidebar divider did not resize');
    const sidebarWidth = (await codeSidebar.boundingBox()).width;
    await command('workbench.files.action.showActiveFileInExplorer');
    const explorerFile = codeSidebar.locator('.explorer-folders-view').getByText('tools-only.txt', { exact: true });
    await explorerFile.waitFor();
    await fileTabs.locator('.tab-actions .action-label').click();
    await until(() => fileTabs.count(), count => count === 0, 'The file did not close');
    await frame.locator('#message').click();
    await explorerFile.click();
    await fileTabs.waitFor(); await assertProjectKept();
    await until(() => fileTabs.getAttribute('class'), value => value.includes('active'), 'A single Explorer click must show its file even when the runtime had focus');
    await fileTabs.click();
    await until(async () => (await call({ action: 'state' })).active, value => value === toolsFileUri, 'Explorer did not activate the opened file in the extension host');
    await call({ action: 'replace', text: 'Edited and saved from the Steam Editor.' });
    await until(async () => (await call({ action: 'state' })).documents.find(document => document.uri === toolsFileUri), document => document?.dirty && document.text === 'Edited and saved from the Steam Editor.', 'The project file did not retain the unsaved edit');
    const closingDirtyFile = fileTabs.locator('.tab-actions .action-label').click();
    const saveConfirmation = page.locator('.monaco-dialog-box');
    await saveConfirmation.waitFor(); await page.keyboard.press('Escape'); await closingDirtyFile;
    await saveConfirmation.waitFor({ state: 'detached' });
    assert.equal(await fileTabs.count(), 1);
    await command('workbench.action.files.save');
    assert.equal(await readFile(toolsFile, 'utf8'), 'Edited and saved from the Steam Editor.');
    await command('studio.internalOpenSteamTool', 'trace');
    await command('workbench.action.findInFiles');
    const searchInput = codeSidebar.locator('.search-widget .search-container textarea');
    await until(() => searchInput.evaluate(input => input === document.activeElement), Boolean, 'The native Search command must retain focus inside the right sidebar');
    await searchInput.fill('Edited and saved from the Steam Editor.'); await searchInput.press('Enter');
    const searchFile = codeSidebar.locator('.results .filematch').getByText('tools-only.txt', { exact: true });
    await searchFile.waitFor();
    await fileTabs.locator('.tab-actions .action-label').click();
    await until(() => fileTabs.count(), count => count === 0, 'The file did not close before opening a search result');
    await codeSidebar.locator('.results a.match').first().click();
    await fileTabs.waitFor(); await assertProjectKept();
    await command('workbench.files.action.showActiveFileInExplorer');
    await page.locator('.studio-steam-tab[data-tab=trace] [role=tab]').click();
    assert.equal(await codeSidebar.isVisible(), false);
    await editorTab.getByRole('tab').click();
    await fileTabs.waitFor(); await codeSidebar.waitFor();
    await assertToolsToggle(); await codeSidebar.waitFor();
    await until(() => codeSidebar.boundingBox(), rect => Math.abs(rect.width - sidebarWidth) < 2, `Hiding tools must preserve the resized sidebar width (${sidebarWidth})`);
    await page.screenshot({ path: path.join(proof, `${language}-editor-explorer.png`) });
    check(`${language}: Editor groups file tabs, opens project files from native Explorer and Search, saves edits, honors dirty-close cancellation and retains the sidebar across tools`);
    await fileTabs.click();
    await until(async () => (await call({ action: 'state' })).active, value => value === toolsFileUri, 'The source tab must have focus before editor commands');
    for (const action of ['splitEditorRight', 'splitEditorDown']) {
      await command(`workbench.action.${action}`);
      await until(toolsGroups, value => value === 2, 'Tool workspace did not split');
      await until(() => fileTabs.count(), value => value === 2, 'Split copies must have independent tabs');
      await fileTabs.last().locator('.tab-actions .action-label').click();
      await until(toolsGroups, value => value === 1, 'Closing the split tab did not remove its empty group');
      await until(() => fileTabs.count(), value => value === 1, 'Closing a split removed the surviving file tab');
      await assertProjectKept();
      await fileTabs.click();
    }
    for (const action of ['moveEditorToFirstGroup', 'splitEditorToFirstGroup']) {
      await command(`workbench.action.${action}`); await assertProjectKept();
      assert.equal(await fileTabs.count(), 1);
    }
    check(`${language}: right and down tool splits close cleanly; moves and copies into the first column preserve the runtime`);
    await command('workbench.action.openSettings'); await assertProjectKept();
    await call({ action: 'diff' }); await assertProjectKept();
    await call({ action: 'webview' });
    await tabList.getByRole('tab', { name: 'Workspace Probe', exact: true }).waitFor();
    await assertProjectKept();
    const probe = await until(async () => {
      for (const candidate of page.frames()) { if (await candidate.locator('#workspace-probe').isVisible().catch(() => false)) { return candidate; } }
    }, Boolean, 'Generic webview did not open in the tool workspace');
    await probe.locator('#workspace-probe').fill('Preserve this tab state');
    await page.locator('.studio-steam-tab[data-tab=trace] .studio-steam-tab-select').click();
    await tabList.getByRole('tab', { name: 'Workspace Probe', exact: true }).click();
    assert.equal(await probe.locator('#workspace-probe').inputValue(), 'Preserve this tab state');
    await assertProjectKept();
    const probeRect = await probe.locator('#workspace-probe').boundingBox(), rightRect = await page.locator('.part.auxiliarybar').boundingBox();
    assert.ok(probeRect.x >= rightRect.x && probeRect.x + probeRect.width <= rightRect.x + rightRect.width);
    assert.ok(probeRect.y >= rightRect.y && probeRect.y + probeRect.height <= rightRect.y + rightRect.height);
    // This checks hit testing across webview overlays as well as DOM visibility.
    await probe.locator('#workspace-probe').click({ trial: true });
    const activeProbeTab = await page.locator('.studio-steam-tab.active').getAttribute('data-tab');
    await assertToolsToggle();
    assert.equal(await page.locator('.studio-steam-tab.active').getAttribute('data-tab'), activeProbeTab);
    await probe.locator('#workspace-probe').click({ trial: true });
    await page.screenshot({ path: path.join(proof, `${language}-workspace-tabs.png`) });
    check(`${language}: explicit first-column files, settings, diffs and generic webviews open on the right while the live project and its result stay intact`);
    await call({ action: 'webview', viewType: 'studio.project', title: 'Secondary Project Probe' });
    const secondary = tabList.locator('.studio-steam-tab').filter({ has: page.getByRole('tab', { name: 'Secondary Project Probe', exact: true }) });
    await secondary.waitFor(); await assertProjectKept();
    await secondary.locator('.studio-steam-tab-close').click();
    await secondary.waitFor({ state: 'detached' });
    check(`${language}: a second uninitialized project panel uses tools without replacing the selected runtime`);
    const rightDocument = await call({ action: 'untitled', text: 'Keep this unsaved tool workspace document.' });
    await assertProjectKept();

    for (const theme of ['Default Dark Modern', 'Default Light Modern']) {
      await call({ action: 'theme', theme }); await command('studio.openSteamTools');
      assert.equal(await page.locator('.studio-steam-tools h2').textContent(), language === 'en' ? 'Open Tools' : '打开工具');
      assert.equal(await page.locator('.studio-steam-tab-list').getAttribute('aria-label'), language === 'en' ? 'Tool Workspace' : '工具工作区');
      // Configuration writes finish before asynchronous theme loading and CSS transitions.
      await until(() => page.locator('.studio-steam-tool').first().evaluate(button => {
        const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
        const context = canvas.getContext('2d');
        const luminance = color => {
          context.fillStyle = color; context.fillRect(0, 0, 1, 1);
          const channels = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map(value => {
            const channel = value / 255; return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
          });
          return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
        };
        const background = luminance(getComputedStyle(button).backgroundColor);
        const foreground = luminance(getComputedStyle(button.querySelector('.studio-steam-tool-label')).color);
        return { background, contrast: (Math.max(background, foreground) + .05) / (Math.min(background, foreground) + .05) };
      }), value => value.contrast >= 4.5 && (theme.includes('Dark') ? value.background < .2 : value.background > .6), 'Tool cards did not finish applying the theme');
      await page.locator('.studio-steam-tools').evaluate(async element => {
        await Promise.all(element.getAnimations({ subtree: true }).map(animation => animation.finished.catch(() => undefined)));
      });
      for (const width of [1440, 1024, 800]) {
        await page.setViewportSize({ width, height: 960 });
        const overflow = await page.locator('.studio-steam-tools').evaluate(element => ({ width: element.clientWidth, scroll: element.scrollWidth }));
        assert.ok(overflow.scroll <= overflow.width + 1);
      }
      await page.setViewportSize({ width: 1440, height: 960 });
      await page.screenshot({ path: path.join(proof, `${language}-${theme.includes('Dark') ? 'dark' : 'light'}.png`) });
    }
    check(`${language}: tools render in light/dark themes from 800 to 1440px without overflow`);
    await command('studio.enterIdeMode');
    await frame.locator('html:not([data-studio-window-chrome])').waitFor({ state: 'attached' });
    await page.locator('.studio-mode-switcher:not(.steam)[aria-busy=false]').waitFor();
    const transitions = await page.evaluate(() => window.studioModeTransitions);
    for (const distance of ['translateX(32px)', 'translateX(-32px)']) {
      assert.ok(transitions.some(effect => effect.frames[0].transform === distance && effect.frames[0].opacity === 0), JSON.stringify(transitions));
    }
    for (const part of ['titlebar', 'statusbar', 'sidebar', 'activitybar']) {
      if (!before[part].visible) continue;
      assert.ok(transitions.some(effect => effect.part.includes(part) && effect.frames[1].opacity === 0), `${part} exits smoothly`);
    }
    await writeFile(path.join(proof, `${language}-transitions.json`), JSON.stringify(transitions, null, 2));
    check(`${language}: the workspace slides in opposite directions while the mode controls remain accessible`);
    const after = await partState();
    assert.equal(await layoutButtons.count(), ideLayoutButtons);
    assert.equal(await toggleTools.isVisible(), false);
    for (const part of Object.keys(before)) {
      assert.equal(after[part].visible, before[part].visible, part);
      if (before[part].visible) { assert.ok(Math.abs(after[part].width - before[part].width) < 2, part); }
    }
    const state = await call({ action: 'state' });
    assert.equal(state.active, documentUri); assert.ok(state.documents.some(document => document.uri === documentUri && document.dirty));
    assert.ok(state.groups.find(group => group.column === 1).tabs.some(tab => tab.uri === rightDocument && tab.dirty));
    await command('studio.enterSteamMode');
    assert.equal(frame.isDetached(), false); assert.equal(frame.url(), resultUrl);
    assert.ok((await frame.locator('.message.assistant').allTextContents()).join('').includes(`mode-persistence-${language}`));
    check(`${language}: IDE layout, dirty documents and the running result frame survive repeated switches`);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await command('studio.enterIdeMode'); await command('studio.enterSteamMode');
    assert.equal(await page.locator('html.studio-mode-transition').count(), 0);
    check(`${language}: reduced motion skips transition effects`);
    await command('studio.internalOpenSteamTool', 'editor');
    await call({ action: 'file', path: toolsFile, column: 1 });
    await instanceList.locator('.tab').filter({ hasText: 'tools-only.txt' }).waitFor();
    await page.locator('.studio-steam-editors:visible .view-line').first().click({ trial: true });
    assert.equal(await call({ action: 'closeTab', column: 1, viewType: 'studio.project' }), true);
    await until(() => page.frames().includes(frame), value => !value, 'Closing the runtime did not dispose its frame');
    assert.equal(await mainGroups(), initialGroups);
    await command('studio.enterSteamMode');
    await until(async () => {
      const state = await call({ action: 'state' });
      return state.groups.find(group => group.column === 1)?.tabs.some(tab => tab.active && tab.viewType?.endsWith('studio.project'));
    }, Boolean, 'Reopening the project must use the left runtime group');
    const reopenedFrame = await until(async () => {
      for (const candidate of page.frames()) {
        if (await candidate.locator('#message').isVisible().catch(() => false)
          && await candidate.locator('#app').getAttribute('data-project-uri').catch(() => undefined) === pathToFileURL(project).href) { return candidate; }
      }
    }, Boolean, 'Reopened runtime did not load');
    const reopenedRect = await reopenedFrame.locator('#message').boundingBox(), runtimeRect = await page.locator('.part.editor:not(.studio-steam-editors)').boundingBox();
    assert.ok(reopenedRect.x >= runtimeRect.x && reopenedRect.x < runtimeRect.x + runtimeRect.width);
    assert.ok(!(await call({ action: 'state' })).groups.filter(group => group.column !== 1).some(group => group.tabs.some(tab => tab.viewType?.endsWith('studio.project'))));
    check(`${language}: closing and reopening the runtime keeps the project on the left with working content`);
    await command('studio.internalOpenSteamTool', 'trace'); await newInstanceButton.click();
    await until(() => instanceList.locator('.tab').count(), value => value === 2, 'The trace panel did not open before reload');
    await instanceList.locator('.tab.active').nth(0).waitFor();
    await visibleToolFrame(toolSelectors.trace);
    await call({ action: 'file', path: toolsFile, column: 1 });
    await instanceList.locator('.tab.active').filter({ hasText: 'tools-only.txt' }).waitFor();
    await page.locator('.studio-steam-editors:visible .view-line').first().waitFor();
    await rm(readyFile, { force: true });
    const reloaded = page.waitForEvent('domcontentloaded', { timeout: 60_000 });
    // The native reload path flushes editor mementos before unloading the workbench.
    await call({ action: 'reload' });
    await reloaded;
    bridge = await until(readReady, value => value.port || value.error, 'Studio extension restart timed out', 120_000);
    assert.equal(bridge.error, undefined, bridge.error);
    await until(() => steam.getAttribute('aria-pressed').catch(() => undefined), value => value === 'true', 'Saved Steam mode was not restored after reload', 120_000);
    await page.locator('.studio-mode-switcher.steam[aria-busy=false]').waitFor();
    if (await toggleTools.getAttribute('aria-expanded') === 'false') await toggleTools.click();
    await instanceList.locator('.tab').filter({ hasText: 'tools-only.txt' }).waitFor();
    await page.locator('.studio-steam-editors:visible .view-line').first().click({ trial: true });
    await command('studio.internalOpenSteamTool', 'trace');
    await until(() => instanceList.locator('.tab').count(), value => value === 2, 'Reload did not restore the trace instance');
    await instanceList.locator('.tab').nth(1).click();
    await visibleToolFrame(toolSelectors.trace);
    check(`${language}: independent trace tool instances survive workbench reload`);
    await command('studio.openSteamTools');
    assert.equal(await page.locator('.studio-steam-tools h2').textContent(), language === 'en' ? 'Open Tools' : '打开工具');
    check(`${language}: the workspace restores Steam mode after reload`);
    await command('studio.enterIdeMode');

    const source = await call({ action: 'untitled', text: 'Restore the maximized source group.' });
    const visibleGroups = () => page.locator('.part.editor:not(.studio-steam-editors) .editor-group-container').evaluateAll(elements => elements.filter(element => {
      const rect = element.getBoundingClientRect(); return rect.width > 0 && rect.height > 0 && getComputedStyle(element).display !== 'none';
    }).length);
    await command('workbench.action.splitEditorRight');
    await until(visibleGroups, value => value === 2, 'IDE did not open two editor groups');
    const groupWidths = () => page.locator('.part.editor:not(.studio-steam-editors) .editor-group-container').evaluateAll(elements => elements.map(element => element.getBoundingClientRect().width));
    const originalWidths = await groupWidths();
    await command('workbench.action.toggleMaximizeEditorGroup');
    await until(visibleGroups, value => value === 1, 'Editor group did not maximize');
    for (const reducedMotion of ['reduce', 'no-preference']) {
      await page.emulateMedia({ reducedMotion });
      for (let attempt = 0; attempt < 3; attempt++) {
        await command('studio.enterSteamMode'); await command('studio.enterIdeMode');
        await until(visibleGroups, value => value === 1, 'Original maximized editor group was not restored');
        assert.equal((await call({ action: 'state' })).active, source);
        await page.waitForTimeout(100);
        assert.equal(await visibleGroups(), 1);
      }
    }
    await command('workbench.action.toggleMaximizeEditorGroup');
    await until(visibleGroups, value => value === 2, 'Restored editor group could not unmaximize');
    const restoredWidths = await groupWidths();
    assert.ok(restoredWidths.every((width, index) => Math.abs(width - originalWidths[index]) < 2), JSON.stringify({ originalWidths, restoredWidths }));
    check(`${language}: maximized editor groups and their active source restore correctly`);

    if (!(await partState()).panel.visible) { await command('workbench.action.togglePanel'); }
    await command('workbench.action.toggleEditorVisibility');
    const editorVisible = () => page.locator('.part.editor:not(.studio-steam-editors)').evaluate(element => {
      const rect = element.getBoundingClientRect(); return rect.width > 0 && rect.height > 0 && getComputedStyle(element).display !== 'none';
    });
    await until(editorVisible, value => !value, 'Panel did not maximize');
    await command('studio.enterSteamMode'); assert.equal(await editorVisible(), true);
    await command('studio.enterIdeMode'); assert.equal(await editorVisible(), false);
    assert.equal((await partState()).panel.visible, true);
    await command('workbench.action.toggleEditorVisibility');
    check(`${language}: a maximized panel restores after returning from Steam mode`);

    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => {
      const animate = Element.prototype.animate;
      Element.prototype.animate = function(frames, options) {
        const effect = animate.call(this, frames, options);
        if (options?.fill === 'both') queueMicrotask(() => effect.cancel());
        return effect;
      };
    });
    await command('studio.enterSteamMode'); await command('studio.enterIdeMode');
    await page.waitForTimeout(100);
    assert.equal(await page.locator('html.studio-mode-transition').count(), 0);
    check(`${language}: cancelled transition animations still finish without page errors`);

    await command('workbench.action.terminal.focus');
    await page.locator('.part.panel .integrated-terminal').waitFor();
    await call({ action: 'terminalInput', text: setTerminalProbe(`mode-${language}`) });
    await command('studio.enterSteamMode');
    await command('workbench.action.terminal.focus');
    await page.locator('.studio-steam-editors[data-tool=terminal]:visible .terminal-editor').first().waitFor();
    await command('workbench.action.terminal.new');
    await command('workbench.action.terminal.split');
    await until(() => instanceList.locator('.tab').count(), value => value >= 3, 'Terminal sessions did not appear in the child tab row');
    assert.equal(await page.locator('.part.auxiliarybar > .title > .title-actions').isVisible(), false);
    assert.ok(await instanceList.count() > 0);
    await instanceList.locator('.tab').first().click();
    assert.equal(await instanceList.locator('.tab').first().getAttribute('aria-selected'), 'true');
    const terminalsBeforeNew = await instanceList.locator('.tab').count();
    await page.locator('.studio-steam-editors[data-tool=terminal]:visible .editor-group-container.active .codicon-plus').click();
    await until(() => instanceList.locator('.tab').count(), value => value === terminalsBeforeNew + 1, 'The child-row add button did not create a shell session');
    const createdTerminal = page.locator('.studio-steam-editors:visible .editor-group-container.active .tab.active');
    await createdTerminal.locator('.tab-actions .action-label').click();
    await until(() => instanceList.locator('.tab').count(), value => value === terminalsBeforeNew, 'Terminal child close did not dispose its session');
    assert.equal((await partState()).panel.visible, false);
    assert.equal(await page.locator('.studio-steam-tab[data-tab=terminal]').count(), 1);
    await page.locator('.studio-steam-tab[data-tab=terminal] .studio-steam-tab-close').click();
    await until(() => page.locator('.studio-steam-tab[data-tab=terminal]').count(), value => value === 0, 'Closing the terminal category immediately reopened it');
    await command('workbench.action.terminal.focus');
    await page.locator('.studio-steam-editors[data-tool=terminal]:visible .terminal-editor').first().waitFor();
    assert.equal(await page.locator('.studio-steam-tab[data-tab=terminal]').count(), 1);
    assert.equal((await partState()).panel.visible, false);
    await command('studio.enterIdeMode');
    await command('workbench.action.terminal.focus');
    await page.locator('.part.panel .integrated-terminal').waitFor();
    const terminalProbe = path.join(directory, 'terminal-session.txt');
    await call({ action: 'terminalInput', text: writeTerminalProbe(terminalProbe) });
    await until(async () => await exists(terminalProbe) ? readFile(terminalProbe, 'utf8') : undefined,
      value => value === `mode-${language}`, 'Mode changes lost the existing shell session');
    await command('workbench.action.terminal.killAll');
    check(`${language}: terminal commands, new sessions and splits use tools; closing its tab and returning to IDE retain the shell session`);

    await command('studio.enterSteamMode'); await command('studio.openSteamTools');
    const browserUrl = 'https://steam-browser.example.test/';
    await context.route(url => url.origin === new URL(browserUrl).origin, route => route.fulfill({ contentType: 'text/html', body: '<input id="browser-tool-probe" value="Browser tool">' }));
    await page.locator('.studio-steam-tool[data-tool=browser]').click();
    const urlPicker = page.locator('.quick-input-widget input'); await urlPicker.fill(browserUrl); await urlPicker.press('Enter');
    const browserFrame = await until(async () => {
      for (const candidate of page.frames()) { if (await candidate.locator('#browser-tool-probe').isVisible().catch(() => false)) { return candidate; } }
    }, Boolean, 'Browser did not open a working page in the tool workspace');
    const browserTabId = await page.locator('.studio-steam-tab.active').getAttribute('data-tab');
    await browserFrame.locator('#browser-tool-probe').fill('Retain this browser state');
    const browserRect = await browserFrame.locator('#browser-tool-probe').boundingBox(), browserToolsRect = await page.locator('.part.auxiliarybar').boundingBox();
    assert.ok(browserRect.x >= browserToolsRect.x && browserRect.x + browserRect.width <= browserToolsRect.x + browserToolsRect.width);
    await command('studio.openSteamTools');
    await page.locator(`.studio-steam-tab[data-tab="${browserTabId}"] .studio-steam-tab-select`).click();
    assert.equal(await browserFrame.locator('#browser-tool-probe').inputValue(), 'Retain this browser state');
    await browserFrame.locator('#browser-tool-probe').click({ trial: true });
    check(`${language}: the browser tool loads an interactive page on the right and retains its tab state`);
    const firstBrowserId = await instanceList.locator('.tab.active').getAttribute('data-resource-name');
    await newInstanceButton.click();
    await urlPicker.fill(`${browserUrl}second`); await urlPicker.press('Enter');
    await until(() => instanceList.locator('.tab').count(), value => value === 2, 'The browser did not create an independent page');
    const secondBrowser = await visibleToolFrame('#browser-tool-probe'); assert.notEqual(secondBrowser, browserFrame);
    const secondBrowserId = await instanceList.locator('.tab.active').getAttribute('data-resource-name');
    await secondBrowser.locator('#browser-tool-probe').fill('Second browser state');
    await instanceList.locator(`[data-resource-name="${firstBrowserId}"]`).click();
    assert.equal(await browserFrame.locator('#browser-tool-probe').inputValue(), 'Retain this browser state');
    await instanceList.locator(`[data-resource-name="${secondBrowserId}"]`).click();
    assert.equal(await secondBrowser.locator('#browser-tool-probe').inputValue(), 'Second browser state');
    await instanceList.locator(`[data-resource-name="${secondBrowserId}"] .tab-actions .action-label`).click();
    await browserFrame.locator('#browser-tool-probe').click({ trial: true });
    assert.equal(await instanceList.locator('.tab').count(), 1);
    assert.ok((await call({ action: 'state' })).groups.find(group => group.column === 1).tabs.some(tab => tab.active && tab.viewType?.endsWith('studio.project')));
    check(`${language}: browser child tabs keep separate interactive pages and closing one preserves the other`);

    await command('studio.openSteamTools'); await page.locator('.studio-steam-tool[data-tool=project]').click();
    await page.locator('.quick-input-widget').waitFor(); await page.locator('.quick-input-widget input').press('Escape');
    const otherProject = path.join(directory, 'external-project'); await mkdir(otherProject);
    await mkdir(path.join(otherProject, 'node_modules/@steamharness'), { recursive: true });
    await symlink(path.join(sourceRoot, 'core'), path.join(otherProject, 'node_modules/steamharness'), projectDependencyLink);
    await symlink(path.join(sourceRoot, 'cli'), path.join(otherProject, 'node_modules/@steamharness/cli'), projectDependencyLink);
    await copyFile(path.join(project, 'index.ts'), path.join(otherProject, 'index.ts'));
    await copyFile(path.join(project, 'configuration.json'), path.join(otherProject, 'configuration.json'));
    const otherManifest = structuredClone(manifest); otherManifest.id = '71d1bc8c-7701-4a75-9ab0-1e301c353239'; otherManifest.name = 'external-tool-project';
    otherManifest.projectInfo.localizedNames = { en: 'External Tool Project', 'zh-cn': '工具区外部项目' };
    await writeProjectFixture(path.join(otherProject, 'package.json'), JSON.stringify(otherManifest));
    const foldersBeforeOther = (await call({ action: 'state' })).folders;
    await command('studio.openProjectInTab', otherProject);
    const findProjectFrame = uri => until(async () => {
      for (const candidate of page.frames()) {
        if (await candidate.locator('#message').isVisible().catch(() => false)
          && await candidate.locator('#app').getAttribute('data-project-uri').catch(() => undefined) === uri) { return candidate; }
      }
    }, Boolean, `Project frame did not open: ${uri}`);
    const otherFrame = await findProjectFrame(pathToFileURL(otherProject).href);
    await otherFrame.locator('#message').fill(`other-project-${language}`); await otherFrame.locator('#send').click();
    await until(() => otherFrame.locator('.message.assistant').allTextContents(), values => values.join('').includes(`other-project-${language}`), 'The other project did not run');
    const otherRect = await otherFrame.locator('#message').boundingBox(); assert.ok(otherRect.x >= browserToolsRect.x);
    const leftProjectFrame = await findProjectFrame(pathToFileURL(project).href);
    assert.equal(await page.locator('.studio-project-label').textContent(), manifest.projectInfo.localizedNames[language === 'en' ? 'en' : 'zh-CN']);
    const leftRect = await leftProjectFrame.locator('#message').boundingBox(); assert.ok(leftRect.x < browserToolsRect.x);
    await command('studio.openProjectInTab', otherProject);
    assert.deepEqual((await call({ action: 'state' })).folders, foldersBeforeOther);
    await rm(readyFile, { force: true });
    const otherReloaded = page.waitForEvent('domcontentloaded', { timeout: 60_000 }); await call({ action: 'reload' }); await otherReloaded;
    bridge = await until(readReady, value => value.port || value.error, 'Studio extension restart timed out', 120_000); assert.equal(bridge.error, undefined);
    await until(() => steam.getAttribute('aria-pressed').catch(() => undefined), value => value === 'true', 'Steam mode did not restore', 120_000);
    await page.locator('.studio-mode-switcher.steam[aria-busy=false]').waitFor();
    if (await toggleTools.getAttribute('aria-expanded') === 'false') await toggleTools.click();
    const restoredOther = await findProjectFrame(pathToFileURL(otherProject).href), restoredLeft = await findProjectFrame(pathToFileURL(project).href);
    const restoredToolsRect = await page.locator('.part.auxiliarybar').boundingBox();
    assert.equal(await page.locator('.studio-project-label').textContent(), manifest.projectInfo.localizedNames[language === 'en' ? 'en' : 'zh-CN']);
    assert.equal(await restoredOther.locator('#app').getAttribute('data-studio-window-chrome'), null);
    await restoredLeft.locator('#app[data-studio-window-chrome]').waitFor();
    assert.ok((await restoredOther.locator('#message').boundingBox()).x >= restoredToolsRect.x);
    assert.ok((await restoredLeft.locator('#message').boundingBox()).x < restoredToolsRect.x);
    assert.deepEqual((await call({ action: 'state' })).folders, foldersBeforeOther);
    check(`${language}: another real project runs in a right-hand tab and reload preserves both project surfaces and the original workspace`);
  } catch (error) {
    console.error(error.stack ?? error);
    const logs = path.join(directory, 'server/data/logs');
    for (const file of await readdir(logs, { recursive: true })) {
      if (file.endsWith('-Studio.log') || file.endsWith('remoteexthost.log')) {
        log += `\n${file}\n${(await readFile(path.join(logs, file), 'utf8')).slice(-10_000)}`;
      }
    }
    await writeFile(path.join(proof, `${language}-server.log`), log);
    await writeFile(path.join(proof, `${language}-errors.json`), JSON.stringify({ errors, consoleMessages,
      nativeTabs: await page?.locator('.studio-steam-editors:visible .tab').evaluateAll(elements => elements.map(element => element.outerHTML)),
      auxiliary: await page?.locator('.part.auxiliarybar').evaluate(element => element.innerHTML.slice(0, 15_000)).catch(() => ''),
      frames: page?.frames().map(frame => frame.url()),
      frameContents: await Promise.all((page?.frames() ?? []).map(async frame => ({
        url: frame.url(), body: await frame.locator('body').innerText({ timeout: 500 }).catch(() => ''),
        html: await frame.locator('body').innerHTML({ timeout: 500 }).then(value => value.slice(-2000)).catch(() => ''),
      }))),
      layout: await page?.evaluate(() => [...document.querySelectorAll('.part.auxiliarybar, .part.editor, .part.editor .editor-container, .monaco-grid-view, .webview-overlay-content, .webview-overlay-content > iframe')].map(element => ({
        computed: {height: getComputedStyle(element).height, margin: getComputedStyle(element).margin, padding: getComputedStyle(element).padding, border: getComputedStyle(element).border, box: getComputedStyle(element).boxSizing}, class: element.className, style: element.getAttribute('style'), parentStyle: element.parentElement.getAttribute('style'),
        rect: element.getBoundingClientRect().toJSON(), parentRect: element.parentElement.getBoundingClientRect().toJSON(), visibility: getComputedStyle(element).visibility,
      }))).catch(() => []),
    }, null, 2));
    await page?.screenshot({ path: path.join(proof, `${language}-failure.png`) }).catch(() => undefined);
    throw error;
  } finally {
    if (log.includes('[agentHost:startupFailure]')) {
      errors.push(`${language}: the local Agent Host failed during workbench startup`);
    }
    await writeFile(path.join(proof, `${language}-console.json`), JSON.stringify({ consoleMessages }, null, 2));
    await browser?.close();
    if (child?.pid) {
      try {
        if (process.platform === 'win32') {
          execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        } else {
          process.kill(-child.pid, 'SIGTERM');
        }
      } catch {}
    }
    if (model) { model.closeAllConnections(); await new Promise(resolve => model.close(resolve)); }
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
await writeFile(path.join(proof, 'report.json'), JSON.stringify({ checks, errors }, null, 2));
assert.deepEqual(errors, []);
