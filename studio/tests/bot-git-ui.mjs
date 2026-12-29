// Exercise the shared conversation page and the actual Studio frame without a foreground window.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import { projectFrameHtml } from '../extensions/studio-workstation/src/workflow-webview.ts';

const cli = path.resolve(import.meta.dirname, '../../cli');
const proof = path.resolve(import.meta.dirname, '../.studio/bot-git');
await mkdir(proof, { recursive: true });
const result = await build({ entryPoints: [path.join(cli, 'src/web/ui/main.ts')], bundle: true, write: false, outfile: 'workflow-ui.js',
  loader: { '.svg': 'dataurl' }, platform: 'browser', target: 'es2022' });
const assets = new Map(result.outputFiles.map(file => ['/' + path.basename(file.path), file.contents]));
assets.set('/theme.css', await readFile(path.join(cli, 'src/web/theme.css')));
for (const file of ['codicon.css', 'codicon.ttf']) assets.set('/' + file, await readFile(path.join(cli, 'node_modules/@vscode/codicons/dist', file)));
const browser = await chromium.launch({ channel: process.env.STEAMHARNESS_UI_BROWSER ?? 'chrome', headless: true });
try {
  for (const [locale, theme, width, studio] of [['zh-cn', 'light', 1160, false], ['en', 'dark', 990, true], ['zh-cn', 'dark', 390, true], ['en', 'light', 320, false]]) {
    const page = await browser.newPage({ viewport: { width, height: 750 } });
    const errors = []; page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
    page.setDefaultTimeout(7000);
    const id = randomUUID(), projectUri = 'file:///app', zh = locale === 'zh-cn';
    const frame = projectFrameHtml('http://localhost/chat', 'Git', projectUri, theme, randomUUID(), locale,
      undefined, 'restore', false, false, true, undefined, { botChats: true });
    await page.route('http://localhost/**', route => {
      const name = new URL(route.request().url()).pathname;
      if (name === '/studio') return route.fulfill({ contentType: 'text/html', body: frame });
      if (name === '/chat') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="' + locale + '" data-theme="' + theme + '">'
        + '<head><meta charset="utf-8"><link rel="stylesheet" href="/theme.css"><link rel="stylesheet" href="/workflow-ui.css"><link rel="stylesheet" href="/codicon.css"></head>'
        + '<body><div id="app"></div><script type="module" src="/workflow-ui.js"></script></body></html>' });
      if (!assets.has(name)) return route.abort();
      return route.fulfill({ body: Buffer.from(assets.get(name)), contentType: name.endsWith('.css') ? 'text/css' : name.endsWith('.js') ? 'text/javascript' : 'font/ttf' });
    });
    await page.addInitScript(({ id, projectUri, zh }) => {
      const project = { id: 'app', uri: projectUri, name: 'Atlas', folderPath: '/app', projectType: 'bot', fields: [], entrypoints: [],
        entries: [{ entryId: 'main', name: 'Atlas', type: 'bot', root: '.', entry: 'index.ts' }], entryId: 'main', defaultEntry: 'main',
        conversation: { inputQueue: { enabled: true }, folderSelection: { enabled: true, options: [{ id: '/app', path: '/app', name: 'Atlas' }], lastWorkdir: '/app' } } };
      const session = { id, title: zh ? '更新搜索结果' : 'Update search results', messages: [], draft: { text: '', attachments: [] } };
      const state = { type: 'state', project, sessions: [session], activeId: id, serverInstanceId: 'server', running: false, botGit: true };
      const repository = { id: 'root', branch: 'dev', head: 'abc', dirty: true, changed: 2, ahead: 1, behind: 0, upstream: 'origin/dev',
        branches: ['dev', 'main', 'feature/search', 'origin/main'].map(name => ({ name, ref: (name.startsWith('origin/') ? 'refs/remotes/' : 'refs/heads/') + name, commit: 'abc' })) };
      const review = { files: [
        { path: 'src/components/SearchResults.ts', status: 'modified', additions: 2, deletions: 1,
          hunks: [{ oldStart: 32, newStart: 32, lines: [' function results(items) {', '-  return items;', '+  const visible = items.filter(item => item.visible);', '+  return visible;', ' }'] }] },
        { path: 'src/tests/search.test.ts', status: 'added', additions: 1, deletions: 0, hunks: [{ oldStart: 0, newStart: 1, lines: ['+expect(results([])).toEqual([]);'] }] },
      ] };
      const emit = data => requestAnimationFrame(() => dispatchEvent(new MessageEvent('message', { data: structuredClone(data) })));
      window.messages = [];
      window.acquireVsCodeApi = () => ({
        getState() {}, setState() {},
        postMessage(message) {
          window.messages.push(message);
          const { type, requestId } = message;
          if (type === 'ready') emit(state);
          if (type === 'navigate') emit({ type: 'navigated', requestId, activeId: id, projectUri });
          if (type === 'bot-git-repository') {
            const reply = () => emit({ type: type + '-result', requestId, repository });
            if (window.deferGit) window.replyGit = reply;
            else reply();
          }
          if (type === 'bot-git-review') emit({ type: type + '-result', requestId, review });
          if (type === 'bot-git-workspace') emit({ type: type + '-result', requestId, workspace: { repository, review, target: 'origin/dev',
            incoming: [], outgoing: ['abc Update search results'], ticket: crypto.randomUUID(), actions: ['fetch', 'push'] } });
          if (type === 'send') window.finishSend = () => {
            session.messages = [{ id: 'text', role: 'user', content: message.text, input: { requestId, params: {} } },
              { id: requestId, role: 'assistant', status: 'success', model: 'Atlas', gitReview: { files: review.files.map(({ hunks, ...file }) => file) },
                content: zh ? '搜索结果现在只显示可见项，并补充了空列表的测试。' : 'Search results now show only visible items. I also added a test for empty lists.' }];
            emit({ type: 'sent', requestId, projectUri, sessionId: id }); emit(state);
          };
        },
      });
    }, { id, projectUri, zh });
    await page.goto('http://localhost/' + (studio ? 'studio' : 'chat'));
    const view = studio ? page.frameLocator('#workflow-frame') : page;
    const git = view.locator('.git-picker'), popup = view.locator('#git-options');
    await git.click();
    await popup.locator('[role=switch]').click();
    assert.equal(await popup.locator('[role=switch]').getAttribute('aria-checked'), 'true');
    assert.equal(await popup.getByText('Environment').count(), 0);
    const capture = async name => {
      const box = await view.locator('#app').evaluate(app => [app.ownerDocument.documentElement.scrollWidth, app.ownerDocument.documentElement.clientWidth]);
      assert.equal(box[0], box[1], 'no horizontal page overflow');
      await page.screenshot({ path: path.join(proof, name + '-' + width + '.png') });
    };
    await capture('branches');
    const input = popup.locator('input');
    await input.fill('origin');
    const geometry = () => popup.evaluate(node => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return [x, y, width, height];
    });
    const before = await geometry();
    await popup.evaluate(node => {
      const owner = node.ownerDocument.defaultView;
      owner.selectedBranch = node.querySelector('[data-active=true]');
      owner.deferGit = true;
      owner.dispatchEvent(new Event('focus'));
    });
    await page.waitForFunction(() => Array.from(window.frames).concat(window).some(frame => !!frame.replyGit));
    assert.equal(await popup.locator('.git-settings [role=status]').textContent(), '');
    assert.deepEqual(await geometry(), before);
    await popup.evaluate(async node => {
      const owner = node.ownerDocument.defaultView;
      owner.deferGit = false;
      owner.replyGit();
      await new Promise(resolve => owner.requestAnimationFrame(() => owner.requestAnimationFrame(resolve)));
    });
    assert.deepEqual(await geometry(), before);
    assert.ok(await popup.evaluate(node => node.querySelector('[data-active=true]') === node.ownerDocument.defaultView.selectedBranch));
    assert.equal(await input.inputValue(), 'origin');
    await input.press('Enter');
    assert.match(await git.textContent(), /origin\/main/);
    await view.locator('#message').fill(zh ? '只显示可见的搜索结果，并补充测试。' : 'Show only visible search results and add a test.');
    await view.locator('#send').click();
    assert.equal(await git.getAttribute('aria-busy'), 'true');
    await view.locator('#message').fill('pending');
    assert.equal(await view.locator('#send').isDisabled(), true);
    await view.locator('#message').press('Enter');
    assert.equal(await view.locator('#app').evaluate(app => app.ownerDocument.defaultView.messages.filter(m => m.type === 'send').length), 1);
    await view.locator('#message').fill('');
    await view.locator('#app').evaluate(app => app.ownerDocument.defaultView.finishSend());
    await view.locator('.git-review').waitFor();
    assert.equal(await view.locator('#app').evaluate(app => app.ownerDocument.defaultView.messages.find(m => m.type === 'send').gitStart.ref), 'refs/remotes/origin/main');
    assert.equal(await view.locator('.git-files button').count(), 2);
    await capture('summary');
    await view.locator('.git-files button').last().click();
    await view.locator('.git-code').getByText('expect(results', { exact: false }).waitFor();
    await view.locator('.git-file-select').selectOption('0');
    assert.equal(await view.locator('.git-code .added').count(), 2);
    await capture('diff');
    await page.keyboard.press('Escape');
    await view.locator('.git-dialog').waitFor({ state: 'detached' });
    if (studio) {
      await page.waitForFunction(() => messages.some(m => m.type === 'workflow-bot-git' && m.git?.changed === 2));
      await page.evaluate(id => dispatchEvent(new MessageEvent('message', { data: { type: 'workflow-host', botChat: { action: 'git-preview', id } } })), id);
      await view.locator('.git-workspace').waitFor();
      await capture('workspace');
      await view.locator('[data-action=fetch]').click();
      await page.waitForFunction(() => messages.some(m => m.type === 'workflow-git-action' && m.action === 'fetch'));
      const command = await page.evaluate(() => messages.find(m => m.type === 'workflow-git-action'));
      assert.deepEqual(Object.keys(command).sort(), ['action', 'requestId', 'ticket', 'type']);
    }
    assert.deepEqual(errors, []); await page.close();
  }
  console.log('Git conversation browser checks passed', proof);
} finally { await browser.close(); }
