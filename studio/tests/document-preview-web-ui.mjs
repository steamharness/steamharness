// Exercise the registered extension and its native Webview transport in a
// headless workbench; renderer-only tests cannot detect extension identity loss.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, glob, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import { ROOT, assertUpstream } from '../scripts/distribution.mjs';
import { startGateway } from '../scripts/web/gateway.mjs';
import catalog from '../extensions/professional-preview/catalog.json' with { type: 'json' };

const source = process.env.STUDIO_TEST_PREVIEW_FILES;
const modelVsix = process.env.STUDIO_TEST_MODEL_VSIX;
const professional = process.env.STUDIO_TEST_PROFESSIONAL_VSIX;
const installPreviews = process.env.STUDIO_TEST_INSTALL_PREVIEWS === '1';
if (installPreviews) {
  assert.ok(professional && process.env.STEAMHARNESS_STORE_DEV_VERIFY_KEY);
  for (const origin of [process.env.STEAMHARNESS_STUDIO_INTERNAL_SERVER_URL, process.env.STEAMHARNESS_STORE_DEV_EXTENSION_URL]) {
    assert.equal(new URL(origin).hostname, '127.0.0.1', 'Use an isolated loopback Store for installation tests');
  }
}
const deviceScaleFactor = Number(process.env.STUDIO_TEST_DPR ?? 1);
const softwareView = modelVsix && process.env.STUDIO_TEST_MODEL_NO_GPU === '1';
assert.ok(source, 'Set STUDIO_TEST_PREVIEW_FILES to a folder containing the sample files.');
const languages = process.env.STUDIO_TEST_UI_LANGUAGE ? [process.env.STUDIO_TEST_UI_LANGUAGE] : ['en', 'zh-cn'];
assert.ok(languages.every(language => ['en', 'zh-cn'].includes(language)));
const upstream = await assertUpstream();
const proofDir = path.join(ROOT, installPreviews ? '.studio/preview-install-web' : professional ? '.studio/professional-preview-web' : softwareView ? '.studio/model-preview-software' : modelVsix ? '.studio/model-preview-web' : '.studio/document-preview-web');
await mkdir(proofDir, { recursive: true });
const names = await readdir(source), originals = new Map(), proof = { checks: [], screenshots: [] };
const formats = professional ? ['vsdx', 'mat', 'dxf', 'm', 'tex', 'glb', 'stl'] : modelVsix ? ['glb', 'stl'] : ['pdf', 'docx', 'pptx', 'xlsx', 'tex', 'heic'];
if (professional && names.some(n => /\.slx$/i.test(n))) formats.unshift('slx');
for (const extension of formats) {
  const name = names.find(name => name.toLowerCase().endsWith(`.${extension}`)) ?? (professional && extension === 'tex' ? '01-LaTeX/main.tex' : undefined);
  assert.ok(name, `Missing ${extension} sample`);
  const bytes = await readFile(path.join(source, name));
  originals.set(extension, { name: path.basename(name), sourceName: name, hash: createHash('sha256').update(bytes).digest('hex') });
}
const vsixs = modelVsix ? [modelVsix] : [];
if (professional) {
  const packages = await readdir(professional);
  for (const kind of [...Object.keys(catalog), 'model']) {
    const pinned = catalog[kind]?.version;
    const matches = packages.filter(n => n.startsWith(`steamharness.${kind}-preview-`) && n.endsWith('.vsix') && (!pinned || n.endsWith(`-${pinned}.vsix`)));
    assert.equal(matches.length, 1, `Expected a single ${kind} package`);
    vsixs.push(path.resolve(professional, matches[0]));
  }
}
async function until(read, message, timeout = 60_000) {
  for (const deadline = Date.now() + timeout; Date.now() < deadline;) {
    const result = await read(); if (result) return result;
    await delay(100);
  }
  throw new Error(message);
}

async function installFromFile(page, extension, kind, language) {
  const placeholder = page.locator('.part.editor .monaco-editor-pane-placeholder:visible');
  const primary = placeholder.getByRole('button', { name: language === 'zh-cn' ? '安装并预览' : 'Install and Preview' });
  const lens = page.locator('.part.editor .codelens-decoration a').filter({ hasText: /安装「.*」并预览|Install .* and preview/ });
  const action = primary.or(lens).first();
  await action.waitFor({ timeout: 18_000 });
  if (await primary.isVisible()) {
    assert.ok((await placeholder.innerText()).includes(`.${extension}`));
    assert.equal(await placeholder.getByRole('button').count(), 2);
  }
  const shot = `${language}-${extension}-install.png`;
  await page.screenshot({ path: path.join(proofDir, shot) }); proof.screenshots.push(shot);
  const dialog = page.locator('.monaco-dialog-box');
  await action.click(); await dialog.waitFor();
  assert.ok((await dialog.innerText()).includes(`steamharness.${kind}-preview`));
  if (extension === 'slx') {
    await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'hidden' });
    await primary.click(); await dialog.waitFor();
  }
  await dialog.locator('.monaco-button').filter({ hasText: /安装|Install/ }).first().click();
  await dialog.waitFor({ state: 'hidden' });
  proof.checks.push(`${language}: install ${kind} directly from .${extension}`);
  console.log(`[OK] ${proof.checks.at(-1)}`);
}
async function painted(canvas) {
  await canvas.waitFor();
  await canvas.evaluate(node => new Promise((resolve, reject) => {
    const deadline = Date.now() + 30_000;
    const inspect = () => {
      const bytes = node.getContext('2d').getImageData(0, 0, node.width, node.height).data;
      let colored = 0;
      for (let index = 0; index < bytes.length; index += 16) {
        if (bytes[index + 3] && Math.min(bytes[index], bytes[index + 1], bytes[index + 2]) < 240) ++colored;
      }
      if (colored > 10) resolve();
      else if (Date.now() > deadline) reject(new Error('Preview canvas remained empty'));
      else requestAnimationFrame(inspect);
    };
    inspect();
  }));
}

async function checkSlxLayout(page, frame, language) {
  const size = page.viewportSize();
  const viewport = frame.locator('.slx-view .drawing-scroll');
  const blocks = frame.locator('.slx-block');
  const power = frame.locator('.slx-block[aria-label^="powergui ·"]').first();
  // Set width first: the toolbar can wrap, changing the available height.
  const width = size.width - await viewport.evaluate(node => node.offsetWidth) + 1080;
  await page.setViewportSize({ width, height: size.height });
  await frame.waitForFunction(() => document.querySelector('.drawing-scroll').offsetWidth === 1080, null, { timeout: 5000 });
  await (await power.count() ? power : blocks.first()).click();
  await frame.locator('.slx-info strong').waitFor();
  // Place the model just beyond the vertical overflow threshold. Subtracting
  // a scrollbar from the width would make the scaled model fit again.
  const { current, target } = await viewport.evaluate(node => {
    const box = node.querySelector('svg').viewBox.baseVal;
    const padding = 2 * parseFloat(getComputedStyle(node).padding);
    const full = (node.offsetWidth - padding) * box.height / box.width + padding;
    return { current: node.offsetHeight, target: Math.min(900, Math.max(450, Math.round(full) - 5)) };
  });
  await page.setViewportSize({ width, height: size.height - current + target });
  await frame.waitForFunction(h => document.querySelector('.drawing-scroll').offsetHeight === h, target, { timeout: 5000 });
  async function stable() {
    await viewport.hover();
    const samples = await viewport.evaluate(async node => {
      const frames = new Set(), errors = [];
      const onError = event => { if (event.message.includes('ResizeObserver')) errors.push(event.message); };
      window.addEventListener('error', onError);
      for (let i = 0; i < 60; ++i) {
        await new Promise(requestAnimationFrame);
        const { x, y, width, height } = node.querySelector('svg').getBoundingClientRect();
        frames.add([x, y, width, height, node.clientWidth, node.clientHeight, node.scrollLeft, node.scrollTop].join(','));
      }
      window.removeEventListener('error', onError);
      return { frames: [...frames], errors, overflow: node.scrollWidth - node.clientWidth };
    });
    assert.equal(samples.frames.length, 1, `SLX moved while idle: ${samples.frames.join(' / ')}`);
    assert.deepEqual(samples.errors, []);
    assert.equal(samples.overflow, 0, 'Fit to width must not introduce horizontal scrolling');
  }
  await stable();
  const screenshot = `${language}-slx-selected.png`;
  await frame.locator('#preview-app').screenshot({ path: path.join(proofDir, screenshot) });
  proof.screenshots.push(screenshot);
  const other = frame.locator('.slx-block[aria-label^="Goto6 ·"]').first();
  if (await other.count()) {
    await other.click();
    assert.equal(await frame.locator('.slx-info strong').innerText(), 'Goto6');
  }
  await frame.locator('.codicon-zoom-in').click();
  assert.equal(await frame.locator('.zoom-label').innerText(), '125%');
  assert.ok(await viewport.evaluate(node => node.scrollWidth > node.clientWidth));
  await frame.locator('.codicon-screen-full').click();
  await stable();
  await frame.locator('.slx-info .codicon-close').click();
  await page.setViewportSize(size);
  proof.checks.push(`${language}: SLX selection and return to fit stable for 60 frames each at ${deviceScaleFactor}x`);
  console.log(`[OK] ${proof.checks.at(-1)}`);
}

async function checkModel(page, frame, extension, language) {
  const surface = frame.locator(softwareView ? '.model-view > svg' : '.model-view > canvas');
  await surface.waitFor();
  // Read rendered pixels from a screenshot: WebGL doesn't preserve its back buffer.
  const pixels = async () => page.evaluate(async base64 => {
    const png = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    const image = await createImageBitmap(new Blob([png]));
    const ctx = new OffscreenCanvas(160, 120).getContext('2d');
    ctx.drawImage(image, 0, 0, 160, 120); image.close();
    const { data } = ctx.getImageData(0, 0, 160, 120);
    let painted = 0, edge = 0, hash = 0;
    for (let i = 0; i < data.length; i += 4) {
      const x = i / 4 % 160, y = Math.floor(i / 640);
      if (Math.abs(data[i] - data[0]) + Math.abs(data[i+1] - data[1]) + Math.abs(data[i+2] - data[2]) > 40) {
        ++painted; if (!x || x === 159 || !y || y === 119) ++edge;
        hash += i * data[i + 1];
      }
    }
    return painted > 150 && !edge ? hash : undefined;
  }, (await surface.screenshot()).toString('base64'));
  const original = page.viewportSize();
  const toggled = [];
  async function toggle(key) {
    await page.locator('.part.editor .tab.active').first().click();
    await page.keyboard.press(key);
  }
  for (const [mode, size] of [['desktop', original], ['narrow', { width: 390, height: 810 }]]) {
    if (mode === 'narrow') {
      for (const [part, key] of [['auxiliarybar', 'ControlOrMeta+Alt+b'], ['sidebar', 'ControlOrMeta+b']]) {
        const sidebar = page.locator(`.part.${part}`);
        if (await sidebar.isVisible()) {
          await toggle(key); toggled.push(key);
          await sidebar.waitFor({ state: 'hidden', timeout: 4_000 });
        }
      }
    }
    await page.setViewportSize(size);
    const initial = await until(pixels, 'Expected a non-empty framed model', 10_000);
    const shot = `${language}-${extension}-${mode}.png`;
    await page.screenshot({ path: path.join(proofDir, shot) }); proof.screenshots.push(shot);
    const box = await surface.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down(); await page.mouse.move(box.x + box.width * 0.61, box.y + box.height * 0.56, { steps: 5 }); await page.mouse.up();
    await until(async () => { const next = await pixels(); return next && next !== initial; }, 'Drag did not rotate the model', 5_000);
    const reset = frame.getByRole('button', { name: language === 'zh-cn' ? '重置视角' : 'Reset view' });
    await reset.click(); await frame.locator('.codicon-zoom-out').click();
    await until(async () => { const next = await pixels(); return next && next < initial; }, 'Zoom out did not change the model', 5_000);
    await reset.click();
  }
  await page.setViewportSize(original);
  for (const key of toggled.reverse()) await toggle(key);
  if (softwareView) {
    assert.match(await frame.locator('.model-tools').innerText(), /WebGL/);
  } else {
    const wire = frame.getByRole('button', { name: language === 'zh-cn' ? '线框' : 'Wireframe' });
    await wire.click(); assert.equal(await wire.getAttribute('aria-pressed'), 'true'); await wire.click();
  }
}

for (const language of languages) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'studio-preview-web-')));
  const folder = path.join(directory, 'files'), extensions = path.join(directory, 'extensions');
  const readyFile = path.join(directory, 'ready.json');
  const token = randomBytes(24).toString('hex'), backendKey = randomBytes(32).toString('hex');
  const registry = path.join(directory, 'previews.json');
  let browser, child, gateway, page, log = '';
  try {
    await mkdir(path.join(folder, '.vscode'), { recursive: true }); await mkdir(extensions);
    const companion = path.join(extensions, 'preview-test'); await mkdir(companion);
    await writeFile(path.join(companion, 'package.json'), JSON.stringify({ name: 'preview-test', publisher: 'studio-test',
      version: '0.0.1', engines: { vscode: '^1.140.0' }, main: './extension.cjs', extensionKind: ['workspace'], activationEvents: ['onStartupFinished'] }));
    await writeFile(path.join(companion, 'extension.cjs'), `const vscode=require('vscode'),fs=require('node:fs/promises');
      exports.activate=async()=>{let result;try{const extension=vscode.extensions.getExtension('studio.studio-workstation');
        vscode.workspace.onDidOpenTextDocument(d=>{if(d.languageId==='matlab')void fs.writeFile(process.env.STUDIO_TEST_PREVIEW_READY+'.matlab',d.uri.path);});
        if(!extension)throw new Error('Studio extension is unavailable');await extension.activate();result={ready:true,language:vscode.env.language};
      }catch(error){result={error:error.message};}await fs.writeFile(process.env.STUDIO_TEST_PREVIEW_READY,JSON.stringify(result));};`);
    for (const { sourceName, name } of originals.values()) await copyFile(path.join(source, sourceName), path.join(folder, name));
    if (vsixs.length && !installPreviews) {
      execFileSync(process.execPath, ['out/server-main.js', '--server-data-dir', path.join(directory, 'server'),
        '--extensions-dir', extensions, ...vsixs.flatMap(vsix => ['--install-extension', path.resolve(vsix)])], {
        cwd: upstream.directory, env: { ...process.env, HOME: directory, USERPROFILE: directory, VSCODE_DEV: '1', NODE_ENV: 'development' },
      });
    }
    const settings = path.join(directory, '.steamharness/studio/User');
    await mkdir(settings, { recursive: true });
    await writeFile(path.join(settings, 'settings.json'), JSON.stringify({ 'extensions.autoUpdate': false }));
    await writeFile(path.join(folder, '.vscode/settings.json'), JSON.stringify({ 'workbench.startupEditor': 'none',
      'workbench.colorTheme': 'Light Modern', 'git.enabled': false,
      'workbench.secondarySideBar.defaultVisibility': 'hidden' }));
    if (language !== 'en') {
      const data = path.join(directory, 'server/data'); await mkdir(data, { recursive: true });
      await writeFile(path.join(data, 'languagepacks.json'), JSON.stringify({ [language]: { hash: 'studio-test', label: language,
        extensions: [{ extensionIdentifier: { id: 'studio-test.localization' }, version: '1.0.0' }], translations: {} } }));
    }
    child = spawn(process.execPath, [path.join(upstream.directory, 'scripts/code-server.js'), '--host', '127.0.0.1', '--port', '0',
      '--connection-token', token, '--server-data-dir', path.join(directory, 'server'), '--extensions-dir', extensions,
      '--builtin-extensions-dir', path.join(upstream.directory, 'extensions'), '--disable-workspace-trust', '--force-disable-user-env',
      '--telemetry-level', 'off', '--default-folder', folder], {
      cwd: upstream.directory, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NODE_ENV: 'development', VSCODE_DEV: '1',
        HOME: directory, USERPROFILE: directory, STUDIO_TEST_PREVIEW_READY: readyFile,
        STEAMHARNESS_STUDIO_WEB_REGISTRY: registry, STEAMHARNESS_STUDIO_WEB_BACKEND_KEY: backendKey,
        STEAMHARNESS_CLI_AUTH_DIR: path.join(directory, 'auth'), STEAMHARNESS_DESKTOP_CONFIG_DIR: path.join(directory, 'desktop'),
        VSCODE_SKIP_BUILTIN_EXTENSIONS: 'vscode.vscode-api-tests,GitHub.copilot,GitHub.copilot-chat' },
    });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => {
      log += bytes.toString().replaceAll(token, '[redacted]').replaceAll(backendKey, '[redacted]');
    });
    child.on('error', error => { log += `\n${error.message}`; });
    const port = await until(() => /(?:Web UI available at http:\/\/[^:/\s]+:|Extension host agent listening on )(\d+)/.exec(log)?.[1], 'Studio Web did not start');
    // Serve the real Webview service worker. Fulfilling resource URLs directly masks blob-worker timeouts.
    gateway = await startGateway({ config: { local: { first: 0, last: 0 } }, directory, workbench: Number(port),
      webviewDirectory: path.join(upstream.directory, 'out/vs/workbench/contrib/webview/browser/pre'), proof: backendKey });
    await writeFile(registry, JSON.stringify(gateway.registry), { mode: 0o600 });
    const [origin] = gateway.getStatus().localUrls;
    browser = await chromium.launch({ channel: process.env.STEAMHARNESS_UI_BROWSER ?? 'chrome', headless: true,
      ignoreDefaultArgs: professional ? ['--hide-scrollbars'] : [],
      args: ['--disable-features=LocalNetworkAccessChecks', `--force-device-scale-factor=${deviceScaleFactor}`,
        ...(vsixs.length ? [softwareView ? '--disable-webgl' : '--enable-unsafe-swiftshader'] : [])] });
    const context = await browser.newContext({ locale: language === 'zh-cn' ? 'zh-CN' : 'en-US', deviceScaleFactor,
      viewport: { width: 1440, height: vsixs.length ? 900 : 1220 } });
    await context.addCookies([{ name: 'vscode.nls.locale', value: language, domain: '127.0.0.1', path: '/' }]);
    await context.addInitScript(locale => { globalThis._VSCODE_NLS_LANGUAGE = locale; }, language);
    page = await context.newPage(); page.setDefaultTimeout(45_000);
    page.on('pageerror', error => { log += `\n[browser] ${error.message}`; });
    await page.goto(`${origin}/?${new URLSearchParams({ tkn: token, folder })}`, { waitUntil: 'commit', timeout: 60_000 });
    const ready = await until(async () => JSON.parse(await readFile(readyFile, 'utf8').catch(() => 'null')), 'Studio extension did not activate', 120_000);
    assert.equal(ready.ready, true, ready.error); assert.equal(ready.language, language);
    const installed = new Set();
    for (const [extension, { name }] of originals) {
      const row = page.locator('.explorer-viewlet .monaco-list-row').filter({ has: page.locator('.label-name', { hasText: name }) }).first();
      const opened = Date.now();
      await row.dblclick();
      if (installPreviews && extension !== 'm') {
        const kind = Object.keys(catalog).find(key => catalog[key].formats.includes(extension)) ?? 'model';
        if (!installed.has(kind)) {
          await installFromFile(page, extension, kind, language);
          installed.add(kind);
        }
      }
      if (extension === 'tex' && !professional) {
        await page.locator('.part.editor .tab.active').filter({ hasText: name }).waitFor();
        await page.locator('.part.editor .monaco-editor .view-lines').first().waitFor();
        proof.checks.push(`${language}: TeX opens as source without the optional VSIX`);
        console.log(`[OK] ${proof.checks.at(-1)}`);
        continue;
      }
      if (extension === 'm') {
        await until(async () => (await readFile(readyFile + '.matlab', 'utf8').catch(() => '')).endsWith(name), 'MATLAB script did not get MATLAB syntax', 12_000);
        await page.locator('.part.editor .monaco-editor .view-lines').first().waitFor();
        await page.screenshot({ path: path.join(proofDir, `${language}-script.png`) });
        proof.checks.push(`${language}: MATLAB source opened without executing it`); console.log(`[OK] ${proof.checks.at(-1)}`);
        continue;
      }
      const frame = await until(async () => {
        for (const candidate of page.frames()) {
          if (!await candidate.locator('#preview-app').isVisible().catch(() => false)) continue;
          const error = candidate.locator('.preview-status[role=alert]:visible');
          if (await error.count()) throw new Error(`${name}: ${await error.innerText()}`);
          if (await candidate.locator('#preview-app').getAttribute('data-name') === name) return candidate;
        }
      }, `${name}: preview did not load`);
      const kind = extension === 'tex' ? 'latex' : extension === 'heic' ? 'image' : extension;
      assert.equal(await frame.locator('#preview-app').getAttribute('data-kind'), kind);
      if (installPreviews) assert.equal(await page.locator('.part.editor .tab').filter({ hasText: name }).count(), 1);
      assert.equal(await frame.locator('.preview-readonly').innerText(), language === 'en' ? 'Read-only' : '只读');
      assert.equal(await frame.locator('#preview-content [contenteditable=true]').count(), 0);
      if (extension === 'glb' || extension === 'stl') {
        await checkModel(page, frame, extension, language);
      } else if (extension === 'vsdx' || extension === 'dxf') {
        const drawing = frame.locator('.drawing-page svg').first();
        await drawing.waitFor(); assert.ok(await drawing.locator('path').count());
        if (extension === 'vsdx') {
          const pager = frame.locator('.preview-pager input');
          assert.equal(await pager.getAttribute('max'), '2');
          const before = await drawing.textContent();
          assert.ok(before?.trim());
          await frame.locator('.codicon-chevron-right').click();
          assert.notEqual(await drawing.textContent(), before);
          await frame.locator('#preview-app').screenshot({ path: path.join(proofDir, `${language}-vsdx-page2.png`) });
          await frame.locator('.codicon-chevron-left').click();
        } else {
          const layers = frame.locator('.preview-tools select');
          await layers.selectOption({ index: 1 }); assert.equal(await drawing.locator('g[display=inline]').count(), 1);
          await layers.selectOption({ index: 0 }); assert.ok(await drawing.locator('g[display=inline]').count() > 1);
        }
        await frame.locator('.codicon-zoom-in').click(); assert.equal(await frame.locator('.zoom-label').innerText(), '125%');
        await frame.locator('.codicon-screen-full').click();
      } else if (extension === 'slx') {
        await checkSlxLayout(page, frame, language);
        const pages = frame.locator('.preview-pager input');
        if (await pages.count()) {
          await frame.locator('.codicon-chevron-right').click();
          assert.equal(await pages.inputValue(), '2');
          await frame.locator('#preview-app').screenshot({ path: path.join(proofDir, `${language}-slx-subsystem.png`) });
          await frame.locator('.codicon-chevron-left').click();
        }
      } else if (extension === 'mat') {
        const select = frame.locator('.preview-tools select').first();
        await painted(frame.locator('.mat-plot canvas'));
        const initial = await select.inputValue();
        await select.selectOption('peak_Hz_V');
        assert.deepEqual(await frame.locator('.mat-view tbody td').allTextContents(), ['48', '0.85', '120', '0.3']);
        await select.selectOption('amplitude_V'); await painted(frame.locator('.mat-plot canvas'));
        assert.equal(await frame.locator('.mat-axis select').inputValue(), 'frequency_Hz');
        await frame.locator('#preview-app').screenshot({ path: path.join(proofDir, `${language}-mat-spectrum.png`) });
        await frame.locator('.mat-nav .codicon-chevron-right').click();
        assert.equal(await frame.locator('.mat-view tbody th').first().innerText(), '101');
        await select.selectOption(initial);
      } else if (extension === 'pdf') {
        await painted(frame.locator('.preview-page canvas').first());
        await frame.locator('.textLayer span').first().waitFor();
        assert.ok((await frame.locator('.textLayer').allTextContents()).join('').trim());
      } else if (extension === 'pptx') {
        await painted(frame.locator('.preview-slide canvas'));
      } else if (extension === 'docx') {
        const content = frame.frameLocator('.preview-frame').locator('section.docx').first();
        await content.waitFor(); assert.ok((await content.innerText()).trim());
      } else if (extension === 'xlsx') {
        await frame.locator('[data-cell]').first().waitFor();
        assert.ok((await frame.locator('[data-cell]').allTextContents()).join('').trim());
      } else if (extension === 'tex') {
        assert.ok(await frame.evaluate(() => navigator.serviceWorker.controller?.scriptURL.includes('/_studio/webview/service-worker.js')));
        await painted(frame.locator('.preview-pdf .preview-page canvas').first());
        proof.checks.push(`${language}: ${name} first page painted in ${Date.now() - opened} ms through the Webview service worker`);
        console.log(`[OK] ${proof.checks.at(-1)}`);
        await frame.locator('.textLayer span').first().waitFor();
        assert.ok((await frame.locator('.textLayer').allTextContents()).join('').trim());
      } else {
        assert.ok(await frame.locator('.preview-image img').evaluate(image => image.naturalWidth > 0 && image.naturalHeight > 0));
      }
      const generation = Number(await frame.locator('#preview-app').getAttribute('data-generation'));
      await frame.locator('.preview-toolbar button').last().click();
      await frame.waitForFunction(previous => Number(document.querySelector('#preview-app').dataset.generation) > previous, generation);
      await frame.locator('.preview-status[role=alert]').waitFor({ state: 'hidden' });
      const screenshot = `${language}-${extension}.png`;
      await frame.locator('#preview-app').screenshot({ path: path.join(proofDir, screenshot) });
      if (professional) {
        await page.screenshot({ path: path.join(proofDir, `${language}-${extension}-workbench.png`) });
        if (['vsdx', 'mat', 'dxf', 'slx'].includes(extension)) {
          const size = page.viewportSize();
          const width = await frame.evaluate(() => innerWidth);
          await page.setViewportSize({ width: size.width - width + 320, height: size.height });
          await frame.waitForFunction(() => innerWidth <= 400 && innerWidth > 0, null, { timeout: 5_000 });
          assert.ok(await frame.locator('.preview-toolbar').evaluate(bar => bar.scrollWidth <= bar.clientWidth));
          await frame.locator('#preview-app').screenshot({ path: path.join(proofDir, `${language}-${extension}-narrow.png`) });
          await page.setViewportSize(size);
        }
      }
      proof.screenshots.push(screenshot); proof.checks.push(`${language}: ${extension} renders through the registered extension and refreshes`);
      console.log(`[OK] ${proof.checks.at(-1)}`);
      if (extension === 'tex') {
        const workbench = `${language}-tex-workbench.png`;
        await page.screenshot({ path: path.join(proofDir, workbench) }); proof.screenshots.push(workbench);
        const file = path.join(folder, name), original = await readFile(file);
        const pages = frame.locator('.preview-pdf .preview-page');
        const count = await pages.count();
        if (count > 1) {
          await frame.locator('.preview-pager input').fill('2');
          await frame.locator('.preview-pager input').dispatchEvent('change');
          await painted(pages.nth(1).locator('canvas'));
          assert.ok((await pages.nth(1).locator('.textLayer').innerText()).trim());
          assert.ok(await frame.locator('.preview-pdf').evaluate(node => node.scrollTop > 0));
        }
        await frame.locator('.codicon-zoom-in').click();
        assert.equal(await frame.locator('.zoom-label').innerText(), '125%');
        await writeFile(file, String.raw`\RequirePackage[T1]{fontenc}
\documentclass{IEEEtran}
\PassOptionsToPackage{no-math}{fontspec}
\usepackage[scheme=plain,fontset=fandol]{ctex}
\usepackage{newtxmath,balance}
\setmainfont{texgyretermes-regular.otf}[BoldFont=texgyretermes-bold.otf]
\begin{document}
\textbf{Offline test} 中文排版 $\sum_{k=1}^{n} k$.
\end{document}`);
        await frame.locator('.textLayer').filter({ hasText: '中文排版' }).first().waitFor({ timeout: 120_000 });
        await painted(pages.first().locator('canvas'));
        assert.equal(await frame.locator('.preview-status[role=alert]:visible').count(), 0);
        proof.checks.push(`${language}: IEEE T1 fonts, Chinese text and math from the bundled TeX Live archives`);
        await writeFile(file, '\\documentclass{article}\n\\usepackage{fancyhdr}\n\\begin{document}Optional package loaded.\\end{document}');
        await frame.locator('.textLayer').filter({ hasText: 'Optional package loaded.' }).first().waitFor();
        const assets = await frame.evaluate(() => performance.getEntriesByType('resource').map(entry => new URL(entry.name).pathname));
        for (const asset of ['tectonic_wasm.wasm', 'tectonic-bundle.tar.gz', 'packs/packs-index.json', 'packs/pack-writing.tar.gz']) {
          assert.ok(assets.some(url => url.endsWith(`/document-preview/tex/${asset}`)), `Expected Webview request for ${asset}`);
        }
        await writeFile(file, '\\documentclass{article}\n\\begin{document}\n\\badcommand\n\\end{document}');
        await frame.locator('.preview-status[role=alert]').filter({ hasText: 'Undefined control sequence' }).waitFor();
        assert.match(await pages.first().innerText(), /Optional package loaded\./, 'A TeX error must not discard the last successful preview');
        await writeFile(file, '$$z = 2026$$');
        await frame.locator('.formula .katex').first().waitFor();
        assert.ok(await frame.evaluate(async () => (await document.fonts.load('16px KaTeX_Main')).length > 0));
        assert.equal(await pages.count(), 0);
        await writeFile(file, original);
        await frame.locator('.preview-pdf .textLayer span').first().waitFor();
        assert.equal(await pages.count(), count);
        proof.checks.push(`${language}: LaTeX zoom, on-demand packages, compile errors, standalone math and recovery`);
        console.log(`[OK] ${proof.checks.at(-1)}`);
      }
    }
    for await (const filename of glob('server/logs/**/exthost.log', { cwd: directory })) {
      assert.doesNotMatch(await readFile(path.join(directory, filename), 'utf8'), /Could not identify extension for 'vscode' require call.*studio-workstation|No bundle location found for extension studio.studio-workstation/);
    }
  } catch (error) {
    if (page) await page.screenshot({ path: path.join(proofDir, `${language}-failed.png`) }).catch(() => {});
    console.error(log.slice(-6000)); throw error;
  } finally {
    await writeFile(path.join(proofDir, `${language}.log`), log);
    await browser?.close();
    await gateway?.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      try { if (process.platform === 'win32') child.kill(); else process.kill(-child.pid, 'SIGTERM'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
      const stopped = await Promise.race([exited.then(() => true), delay(10_000, false, { ref: false })]);
      if (!stopped) {
        try { if (process.platform === 'win32') child.kill('SIGKILL'); else process.kill(-child.pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') throw error; }
        await exited;
      }
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
for (const { sourceName, hash } of originals.values()) assert.equal(createHash('sha256').update(await readFile(path.join(source, sourceName))).digest('hex'), hash);
await writeFile(path.join(proofDir, 'proof.json'), `${JSON.stringify(proof, null, 2)}\n`);
