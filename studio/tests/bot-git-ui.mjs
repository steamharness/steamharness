// Exercise the shared conversation page and the actual Studio frame without a foreground window.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import { projectFrameHtml } from '../extensions/studio-workstation/src/workflow-webview.ts';
import { settingsThemeCss } from './settings-ui-fixture.mjs';

const cli = path.resolve(import.meta.dirname, '../../cli');
const proof = path.resolve(import.meta.dirname, '../.studio/bot-git');
await mkdir(proof, { recursive: true });
const result = await build({ entryPoints: [path.join(cli, 'src/web/ui/main.ts')], bundle: true, write: false, outfile: 'workflow-ui.js',
  loader: { '.svg': 'dataurl' }, platform: 'browser', target: 'es2022' });
const assets = new Map(result.outputFiles.map(file => ['/' + path.basename(file.path), file.contents]));
assets.set('/theme.css', await readFile(path.join(cli, 'src/web/theme.css')));
for (const file of ['codicon.css', 'codicon.ttf']) assets.set('/' + file, await readFile(path.join(cli, 'node_modules/@vscode/codicons/dist', file)));
// The iframe adapter below substitutes for Electron's webview transport only.
// Run the actual kernel frame, Git tool, project wrapper, CLI and review view.
const kernel = path.resolve(import.meta.dirname, '../upstream/vscode');
const shell = await build({ stdin: { resolveDir: kernel, contents: `
  import { BotChatFrame } from './src/vs/workbench/browser/studioLaunchpadBotChatFrame.ts';
  import { Event, Emitter } from './src/vs/base/common/event.ts';
  import './src/vs/workbench/browser/media/studioLaunchpad.css';
  import './src/vs/workbench/browser/media/studioLaunchpadBotChats.css';
  const area=document.querySelector('.lp-chat-area');
  const t=(en,zh)=>document.documentElement.lang==='zh-cn'?zh:en;
  const services={keys:{createScoped:()=>({dispose(){}})},views:{resolve:async()=>{}},
    webviews:{createWebviewElement({providedViewType}){
      const child=document.createElement('iframe'), emitter=new Emitter();
      child.id=providedViewType==='studio.launchpadBotChat'?'bot':'review';
      const receive=e=>{if(e.source===child.contentWindow){
        window.messages.push(e.data);emitter.fire({message:e.data});
      }};
      return {setContextKeyService(){}, onFatalError:Event.None,onDidDispose:Event.None,onMessage:emitter.event,
        mountTo(node){addEventListener('message',receive);child.src='/'+(child.id==='bot'?'studio':'review');node.append(child);},
        postMessage(data){child.contentWindow.postMessage(data,location.origin);},
        dispose(){removeEventListener('message',receive);child.remove();emitter.dispose();}
      };
    }}};
  const frame=window.chatFrame=new BotChatFrame('bot',services,area.firstElementChild,'Atlas',{},()=>{},reason=>{throw Error(reason);},
    false,()=>({id:'main',t,kind:'bot',isPlatform:()=>true,folderTarget:()=>undefined}),
    turn=>{if(turn)frame.openGit({},area,turn);});
  window.preview=()=>frame.openGit({},area);
` }, tsconfig: path.join(kernel,'src/tsconfig.json'), bundle: true, write: false, outfile: 'bench.js',
  loader: { '.svg':'dataurl', '.ttf':'dataurl', '.png':'dataurl' }, target: 'es2022' });
for (const file of shell.outputFiles) assets.set('/' + path.basename(file.path), file.contents);
for (const ext of ['js','css']) assets.set('/git-review-ui.' + ext, await readFile(path.resolve(import.meta.dirname,'../extensions/studio-workstation/dist/git-review-ui.' + ext)));
const browser = await chromium.launch({ channel: process.env.STEAMHARNESS_UI_BROWSER ?? 'chrome', headless: true });
try {
  for (const [locale, theme, width, studio] of [['zh-cn', 'light', 1160, false], ['en', 'dark', 990, true], ['zh-cn', 'dark', 390, true], ['en', 'light', 320, false],
    ['zh-cn', 'light', 1340, 'dock'], ['en', 'dark', 1190, 'dock']]) {
    const page = await browser.newPage({ viewport: { width, height: 750 } });
    const errors = []; page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
    page.setDefaultTimeout(7000);
    const id = randomUUID(), projectUri = 'file:///app', zh = locale === 'zh-cn', dock = studio === 'dock';
    const frame = projectFrameHtml('http://localhost/chat', 'Git', projectUri, theme, randomUUID(), locale,
      undefined, 'restore', false, false, true, undefined, { botChats: true });
    await page.route('http://localhost/**', route => {
      const name = new URL(route.request().url()).pathname;
      if (name === '/bench' || name === '/review') {
        const bench = name === '/bench';
        const css = bench ? '.studio-launchpad#test{display:block;pointer-events:auto} .lp-chat-area{height:100%} iframe{border:0;width:100%;height:100%}' : '';
        const body = bench ? '<main class="studio-launchpad" id="test"><div class="lp-chat-area"><div class="lp-chat-body"></div></div></main>' : '<main id="git-dock"></main>';
        const file = bench ? 'bench' : 'git-review-ui';
        return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><link rel="stylesheet" href="/codicon.css"><link rel="stylesheet" href="/${file}.css"><style>${settingsThemeCss(theme)}${css}</style></head>
          <body class="${bench ? 'monaco-workbench studio-launchpad-window' : 'vscode-'+theme}">${body}<script src="/${file}.js"></script></body></html>` });
      }
      if (name === '/studio') return route.fulfill({ contentType: 'text/html', body: frame });
      if (name === '/chat') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="' + locale + '" data-theme="' + theme + '">'
        + '<head><meta charset="utf-8"><link rel="stylesheet" href="/theme.css"><link rel="stylesheet" href="/workflow-ui.css"><link rel="stylesheet" href="/codicon.css"></head>'
        + '<body><div id="app"></div><script type="module" src="/workflow-ui.js"></script></body></html>' });
      if (!assets.has(name)) return route.abort();
      return route.fulfill({ body: Buffer.from(assets.get(name)), contentType: name.endsWith('.css') ? 'text/css' : name.endsWith('.js') ? 'text/javascript' : 'font/ttf' });
    });
    await page.addInitScript(({ id, projectUri, zh, dock }) => {
      window.messages = [];
      if (dock && ['/studio','/review'].includes(location.pathname)) {
        window.acquireVsCodeApi = () => ({ postMessage: message => parent.postMessage(message,location.origin), getState() {}, setState() {} });
        return;
      }
      const project = { id: 'app', uri: projectUri, name: 'Atlas', folderPath: '/app', projectType: 'bot', fields: [], entrypoints: [],
        entries: [{ entryId: 'main', name: 'Atlas', type: 'bot', root: '.', entry: 'index.ts' }], entryId: 'main', defaultEntry: 'main',
        conversation: { inputQueue: { enabled: true }, folderSelection: { enabled: true, options: [
          { id: '/app', path: '/app', name: 'Atlas' },
          { id: '/notes', path: '/notes', name: 'Notes' },
          { id: '/docs', path: '/docs', name: 'Documents' },
          { id: '/ui', path: '/ui', name: 'A project with a long display name' },
        ], lastWorkdir: '/app' } } };
      const session = { id, title: zh ? '更新搜索结果' : 'Update search results', messages: [], draft: { text: '', attachments: [] } };
      const state = { type: 'state', project, sessions: [session], activeId: id, serverInstanceId: 'server', running: false, botGit: true, botGitFolders: true };
      const repository = { id: 'a'.repeat(64), branch: 'dev', head: 'abc', dirty: true, changed: dock && !zh ? 219 : 2, ahead: 1, behind: 0, upstream: 'origin/dev',
        branches: ['dev', 'main', 'feature/search', 'origin/main'].map(name => ({ name, ref: (name.startsWith('origin/') ? 'refs/remotes/' : 'refs/heads/') + name, commit: 'abc' })) };
      const review = { files: [
        { path: 'src/components/SearchResults.ts', status: 'modified', additions: 2, deletions: 1,
          hunks: [{ oldStart: 32, newStart: 32, lines: [' function results(items) {', '-  return items;', '+  const visible = items.filter(item => item.visible);', '+  return visible;', ' }'] }] },
        { path: 'src/tests/search.test.ts', status: 'added', additions: 1, deletions: 0, hunks: [{ oldStart: 0, newStart: 1, lines: ['+expect(results([])).toEqual([]);'] }] },
      ] };
      const large = Array.from({ length: repository.changed }, (_, i) => ({
        path: i ? 'src/search/filter-' + i + '.ts' : review.files[0].path,
        fileId: crypto.randomUUID(), status: 'modified', additions: 0, deletions: 0,
      }));
      const emit = data => requestAnimationFrame(() => dispatchEvent(new MessageEvent('message', { data: structuredClone(data) })));
      window.messages = [];
      window.acquireVsCodeApi = () => ({
        getState() {}, setState() {},
        postMessage(message) {
          window.messages.push(message);
          const { type, requestId } = message;
          if (type === 'ready') emit(state);
          if (type === 'navigate') emit({ type: 'navigated', requestId, activeId: id, projectUri });
          if (type === 'bot-git-folders') {
            emit({ type: type + '-result', requestId, statuses: [
              { id: '/app', branch:'dev', dirty:true }, { id: '/docs', branch:'main', dirty:false },
              { id: '/ui', branch:'feature/a-long-local-branch-for-preview', dirty:true },
            ] });
          }
          if (type === 'bot-git-repository') {
            const result = message.workdir === '/notes' ? undefined
              : message.workdir === '/docs' ? { ...repository, branch: 'main', dirty: false, changed: 0 } : repository;
            const reply = () => emit({ type: type + '-result', requestId, repository: result });
            if (window.deferGit) window.replyGit = reply;
            else reply();
          }
          if (type === 'bot-git-switch') {
            const finish = () => {
              repository.branch = message.selection.ref.replace(/^refs\/(?:heads|remotes\/origin)\//, '');
              emit({ type: type + '-result', requestId, repository: { ...repository } });
            };
            if (message.selection.ref === 'refs/heads/feature/search') window.finishSwitch = finish;
            else finish();
          }
          if (type === 'bot-git-review') emit({ type: type + '-result', requestId, review });
          if (type === 'bot-git-workspace') {
            if (message.fileId) {
              const selected = large.find(file => file.fileId === message.fileId);
              emit({ type: type + '-result', requestId, file: { ...review.files[0], path: selected.path } });
            } else {
              emit({ type: type + '-result', requestId, workspace: { repository, review: message.lazy && !zh ? { files: large } : review,
                target: 'origin/dev', incoming: [], outgoing: ['abc Update search results'], ticket: crypto.randomUUID(), actions: ['fetch', 'push'] } });
            }
          }
          if (type === 'send') window.finishSend = () => {
            if (message.gitStart) {
              session.workdir = '/git-worktrees/demo/12345678-abc';
              session.gitWorktree = { id: '12345678-abc', source: message.workdir, baseRef: message.gitStart.ref, baseCommit: message.gitStart.commit };
              repository.branch = repository.upstream = undefined;
            }
            session.messages = [{ id: 'text', role: 'user', content: message.text, input: { requestId, params: {} } },
              { id: requestId, role: 'assistant', status: 'success', model: 'Atlas', gitReview: { files: review.files.map(({ hunks, ...file }) => file) },
                content: zh ? '搜索结果现在只显示可见项，并补充了空列表的测试。' : 'Search results now show only visible items. I also added a test for empty lists.' }];
            emit({ type: 'sent', requestId, projectUri, sessionId: id }); emit(state);
          };
        },
      });
    }, { id, projectUri, zh, dock });
    await page.goto('http://localhost/' + (dock ? 'bench' : studio ? 'studio' : 'chat'));
    const view = studio ? (dock ? page.frameLocator('#bot') : page).frameLocator('#workflow-frame') : page;
    const git = view.locator('.git-picker'), popup = view.locator('#git-options');
    await git.waitFor();
    assert.equal(await git.getAttribute('data-dirty'),'true');
    assert.equal(await git.textContent(),'dev');
    const folder = view.locator('#folder-selection-current');
    const rows = view.locator('.folder-selection-row');
    await folder.click();
    await rows.nth(0).locator('.folder-git[data-dirty=true]').waitFor();
    assert.equal(await rows.nth(0).locator('.folder-git bdi').textContent(),'dev');
    assert.equal(await rows.nth(1).locator('.folder-git').count(),0);
    assert.equal(await rows.nth(2).locator('.folder-git[data-dirty=false] bdi').textContent(),'main');
    const status = i => rows.nth(i).locator('.folder-git').evaluate(badge => {
      const dot = getComputedStyle(badge,'::after');
      return [badge.textContent,dot.content,dot.width,badge.title];
    });
    assert.deepEqual((await status(0)).slice(0,3),['dev','""','6px']);
    assert.equal((await status(0))[3].includes(zh?'包含本地修改':'With local changes'),true);
    assert.deepEqual((await status(2)).slice(0,2),['main','none']);
    const menu=view.locator('#folder-selection-popover');
    assert.ok(await menu.evaluate(e=>e.getBoundingClientRect().right<=e.ownerDocument.defaultView.innerWidth && e.scrollWidth<=e.clientWidth+1));
    assert.ok(await rows.nth(3).evaluate(e=>e.scrollWidth<=e.clientWidth+1));
    await page.screenshot({path:path.join(proof,'folders-'+width+'.png')});
    const search=view.locator('#folder-selection-search');
    await search.fill('Notes');
    assert.equal(await rows.count(),1);
    await search.fill('');
    assert.equal(await rows.nth(0).locator('.folder-git bdi').textContent(),'dev');
    await search.press('Escape');
    assert.equal(await view.locator('#app').evaluate(e=>e.ownerDocument.defaultView.messages.filter(m=>m.type==='bot-git-folders').length),1);
    const chooseFolder = async name => {
      await folder.click();
      await rows.filter({hasText:name}).click();
    };
    const checkFolder = async name => {
      assert.equal(await folder.textContent(), name);
      assert.equal(await view.locator('#folder-selection button:visible').count(), 1);
      const layers = await folder.evaluate(button => {
        const backgrounds = [];
        for (let el = button; el && !el.classList.contains('composer-with-folder-selection'); el = el.parentElement) {
          const style = getComputedStyle(el);
          if (style.backgroundColor !== 'rgba(0, 0, 0, 0)' || style.boxShadow !== 'none') backgrounds.push(el.className);
        }
        return backgrounds;
      });
      assert.equal(layers.length, 1, 'Expected only the toolbar background, got ' + layers.join(', '));
    };
    await chooseFolder('Notes');
    await git.waitFor({ state:'hidden' });
    await checkFolder('Notes');
    await chooseFolder('Documents');
    await view.locator('.git-picker[data-dirty=false]').waitFor();
    assert.equal(await git.textContent(),'main');
    await chooseFolder('Atlas');
    await view.locator('.git-picker[data-dirty=true]').waitFor();
    assert.equal(await git.textContent(),'dev');
    await checkFolder('Atlas');
    await view.locator('.composer-with-folder-selection').screenshot({ path: path.join(proof, 'composer-' + width + '.png') });
    await folder.hover();
    await checkFolder('Atlas');
    const worktree = [990, 320, 1340].includes(width);
    const toggle = popup.locator('[role=switch]');
    await view.locator('#message').fill('draft');
    await git.click();
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    assert.equal(await popup.locator('.git-hint').textContent(), zh ? '选择分支后，直接在当前目录切换。' : 'Selecting a branch switches to it in the current folder.');
    await page.screenshot({path:path.join(proof,'switch-'+width+'.png')});
    await popup.locator('[data-ref="refs/heads/feature/search"]').click();
    assert.ok(await toggle.isDisabled());
    assert.ok(await view.locator('#send').isDisabled());
    assert.ok(await folder.isDisabled());
    assert.equal(await git.textContent(), 'dev');
    await view.locator('#app').evaluate(app => app.ownerDocument.defaultView.finishSwitch());
    await popup.waitFor({ state:'hidden' });
    assert.equal(await git.textContent(), 'feature/search');
    assert.equal(await view.locator('#message').inputValue(), 'draft');
    await git.click();
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    if (worktree) {
      await toggle.click();
      assert.match(await popup.locator('.git-hint').textContent(), zh ? /不新建分支/ : /without creating a branch/);
    }
    assert.equal(await toggle.getAttribute('aria-checked'), String(worktree));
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
    await page.waitForFunction(() => !!(document.querySelector('#bot')?.contentWindow ?? window).document.querySelector('#workflow-frame')?.contentWindow.replyGit || !!window.replyGit);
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
    await popup.waitFor({ state:'hidden' });
    if (worktree) assert.match(await git.textContent(), /origin\/main/);
    else assert.equal(await git.textContent(), 'main');
    assert.equal(await view.locator('#app').evaluate(app => app.ownerDocument.defaultView.messages.filter(m => m.type === 'bot-git-switch').length),worktree?1:2);
    await view.locator('#message').fill(zh ? '只显示可见的搜索结果，并补充测试。' : 'Show only visible search results and add a test.');
    await view.locator('#send').click();
    assert.equal(await git.getAttribute('aria-busy'), String(worktree));
    assert.equal(await view.locator('.git-context').isVisible(), false, 'Hide the entire strip on first send');
    if (worktree) {
      await view.locator('#message').fill('pending');
      assert.equal(await view.locator('#send').isDisabled(), true);
      await view.locator('#message').press('Enter');
      assert.equal(await view.locator('#app').evaluate(app => app.ownerDocument.defaultView.messages.filter(m => m.type === 'send').length), 1);
      await view.locator('#message').fill('');
    }
    await view.locator('#app').evaluate(app => app.ownerDocument.defaultView.finishSend());
    await view.locator('.git-review').waitFor();
    assert.equal(await view.locator('.git-context').isVisible(), false, 'Keep the strip hidden after the reply');
    const sent = await view.locator('#app').evaluate(app => app.ownerDocument.defaultView.messages.find(m => m.type === 'send'));
    assert.equal(sent.workdir, '/app');
    if (worktree) {
      assert.equal(sent.gitStart.ref, 'refs/remotes/origin/main');
      const details = view.locator('.conversation-worktree');
      await details.waitFor();
      assert.match(await details.textContent(), zh ? /未创建分支（分离 HEAD）/ : /Detached HEAD \(no branch created\)/);
      assert.ok(!(await details.textContent()).includes('steamharness/'));
      assert.equal(await view.locator('#assistant-folder').textContent(), 'app (12345678-abc)');
    } else assert.ok(!Object.hasOwn(sent, 'gitStart'));
    assert.equal(await view.locator('.git-files button').count(), 2);
    await capture('summary');
    if (dock) {
      await page.waitForFunction(() => messages.some(m => m.type === 'workflow-bot-chat' && m.gitTurn));
      await page.evaluate(() => window.preview());
      await page.frameLocator('#review').locator('.git-workspace').waitFor();
      await page.locator('.lp-git-mode[data-mode=turn]').click();
      await page.frameLocator('#review').locator('.git-file-select').waitFor();
      assert.equal(await page.frameLocator('#review').locator('.git-file-select').inputValue(), '0');
    }
    await view.locator('.git-files button').last().click();
    if (dock) {
      const panel = page.frameLocator('#review');
      await panel.locator('.git-code').getByText('expect(results', { exact: false }).waitFor();
      assert.equal(await view.locator('dialog.git-dialog').count(), 0);
      assert.equal(await panel.locator('dialog').count(), 0);
      const chat = await page.locator('#bot').boundingBox(), side = await page.locator('#review').boundingBox();
      assert.ok(chat.width > 360 && side.x >= chat.x + chat.width - 1 && side.width > 300);
      await panel.locator('.git-toggle-files').click();
      await panel.locator('.git-navigation .git-file').first().click();
      assert.equal(await panel.locator('.git-code .added').count(), 2);
      await view.locator('#message').fill(zh ? '请继续检查。' : 'Please keep reviewing.');
      await capture('tool-turn');
      await page.evaluate(() => window.preview());
      await panel.locator('.git-workspace').waitFor();
      await panel.locator('.git-patch').waitFor();
      await capture('tool-workspace');
      if (!zh) {
        const list = panel.locator('.git-navigation .git-file');
        assert.equal(await list.count(), 219);
        await list.last().click();
        await panel.locator('.git-patch[aria-label="src/search/filter-218.ts"]').waitFor();
        const requests = await view.locator('#app').evaluate(app => app.ownerDocument.defaultView.messages.filter(m => m.fileId));
        assert.ok(requests.length < 5 && requests.every(m => !m.path), 'Only selected files are requested by opaque ID');
      }
      await panel.locator('[data-action=fetch]').click();
      await page.waitForFunction(() => messages.some(m => m.type === 'workflow-git-action' && m.action === 'fetch'));
      await page.evaluate(() => {
        const {requestId}=messages.find(m=>m.type==='workflow-git-action');
        document.querySelector('#bot').contentWindow.postMessage({type:'workflow-host',gitResult:{requestId,status:'cancelled'}},location.origin);
      });
      await panel.getByText(zh ? '已取消' : 'Cancelled', { exact: true }).waitFor();
      await page.locator('.lp-git-mode[data-mode=turn]').click();
      await panel.locator('.git-code').getByText('expect(results', { exact: false }).waitFor();
      await page.locator('.lp-tools-close').click();
      await page.locator('.lp-git-tool').waitFor({ state: 'hidden' });
      assert.equal(await view.locator('#message').inputValue(), zh ? '请继续检查。' : 'Please keep reviewing.');
      assert.deepEqual(errors, []); await page.close(); continue;
    }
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
