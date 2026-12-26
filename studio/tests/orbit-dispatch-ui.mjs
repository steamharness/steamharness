import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { register } from 'tsx/esm/api';
import inventory from '../config/capabilities.json' with { type: 'json' };
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';

register();
const home = await mkdtemp(path.join(tmpdir(), 'orbit-dispatch-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.STEAMHARNESS_CLI_AUTH_DIR = path.join(home, 'auth');
process.env.STEAMHARNESS_STUDIO_RUNTIME = '1';
const { initI18n } = await import('../../shared/i18n/index.ts');
const { projectAvatarDataUrl } = await import('../../shared/project-card-metadata/avatar.ts');
const { projectFrameHtml } = await import('../extensions/studio-workstation/src/workflow-webview.ts');
const hosted = process.argv.includes('--studio');
const {entryNavigation,revealEntry}=await import('../extensions/studio-workstation/src/entry-navigation.ts');
const { TraceStore } = await import('../extensions/studio-workstation/src/workflow-trace-store.ts');
const { traceRows } = await import('../extensions/studio-workstation/webview/trace-model.ts');

// Exercise both real wrappers, the extension's ready handshake and two live CLI pages.
// The only adapter is the VS Code webview transport (no desktop window in daily CI).
async function verifyDestination(context,nav,kind,visitSettings) {
  const target=entryNavigation(nav,kind);
  const destination=await context.newPage();
  const source=new URL(app.url); source.pathname='/entries/'+nav.entryId+'/';
  const shell=new URL('/studio-target-'+nav.requestId,app.origin).href;
  const listeners=new Set(), visibility=new Set();
  const firstReceipt=Promise.withResolvers();
  let receipts=0;
  const panel={
    visible:true,onDidDispose:()=>({dispose(){}}),
    onDidChangeViewState(fn){visibility.add(fn);return {dispose:()=>visibility.delete(fn)};},
    webview:{
      onDidReceiveMessage(fn){listeners.add(fn);return {dispose:()=>listeners.delete(fn)};},
      postMessage:message=>destination.evaluate(data=>window.dispatchEvent(new MessageEvent('message',{data})),message),
    },
  };
  const show = visible => {
    panel.visible=visible;
    for(const fn of visibility) fn();
  };
  await destination.exposeFunction('fromFrame',message=>{
    // Park the editor as the destination finishes rendering. Its first receipt
    // must not be accepted while Settings is in front.
    if (message.type==='workflow-entry-ready' && ++receipts===1 && visitSettings) {
      show(false);
      firstReceipt.resolve();
    }
    for(const fn of listeners)fn(message);
  });
  const html=projectFrameHtml(source.href,'Orbit',projectDir,'light','orbit',locale,undefined,
    nav.conversationId?'restore':undefined,false,false,true,
    nav.conversationId?{id:nav.conversationId,entry:true,revision:crypto.randomUUID()}:undefined,
    {showScheduledRun:nav.runId});
  const adapter='<script nonce="orbit">window.acquireVsCodeApi=()=>({getState(){},setState(){},postMessage(message){if(["workflow-entry-ready","workflow-frame-ready"].includes(message.type))void window.fromFrame(message);}});</script>';
  await destination.route(shell,route=>route.fulfill({contentType:'text/html',body:html.replace('</head>',adapter+'</head>')}));
  try {
    const ready=revealEntry(panel,target,false);
    const opening = destination.goto(shell);
    if (visitSettings) {
      await Promise.all([opening,Promise.race([firstReceipt.promise,ready])]);
      assert.equal(panel.visible,false);
      await visitSettings();
      assert.equal(listeners.size,1);
      show(true);
    }
    await Promise.all([opening,ready]);
    if (visitSettings) assert.equal(receipts,2);
    assert.equal(listeners.size,0);
    assert.equal(visibility.size,0);
    const frame=destination.frameLocator('#workflow-frame');
    if(kind==='workflow') await frame.locator('#run-output').filter({hasText:'70'}).waitFor();
    if(kind==='bot') await frame.getByText('Pilot · 12 + 4 t',{exact:true}).first().waitFor();
    if(kind==='kanban') await frame.frameLocator('#kanban-preview').locator('#berth').filter({hasText:'C-12'}).waitFor();
  } finally {await destination.close();}
}
const { startWebServer } = await import('../../cli/src/web/server.ts');
const { offlineModel } = await import('../../cli/src/__tests__/offline-model.ts');
const projectDir = process.env.STEAMHARNESS_TEST_PROJECT || path.resolve(import.meta.dirname, '../examples/orbit-dispatch');
const screenshot = process.env.STEAMHARNESS_BOARD_SCREENSHOT;
const calls = [], errors = [];
const locale = process.env.STEAMHARNESS_TEST_LOCALE || 'zh-CN';
const model = await offlineModel(body => {
  const system = body.messages.find(item => item.role === 'system')?.content ?? '';
  const prompt = body.messages.findLast(item => item.role === 'user')?.content;
  calls.push({ system, prompt });
  if (system.includes('Caller:')) return prompt.includes('HAL') ? 'Pilot · 36 + 4 t' : 'Pilot · 12 + 4 t';
  return system.includes('你是') ? '计划分两次靠泊，第一航次装载 12 吨，第二航次装载 4 吨。建议提前确认 C-12 泊位。' : 'Schedule two visits to berth C-12, carrying 12 t and 4 t.';
});

let app, browser, page;
try {
  initI18n({ preference: locale });
  app = await startWebServer({ projectDir, entryId: 'main', dataDir: home, host: { surface: 'editor', userSettings: model.settings } });
  browser = await chromium.launch({ headless: true, executablePath: process.env.STEAMHARNESS_TEST_CHROMIUM });
  const context = await browser.newContext({ viewport: { width: 1360, height: 850 } });
  context.setDefaultTimeout(12000);
  page = await context.newPage();
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => { if (msg.type() === 'error') console.error(msg.text().slice(0, 180)); });
  if (hosted) {
    // Use Studio's real Webview wrapper. Only the editor API is a test double.
    const shell = new URL('/studio-test', app.origin).href;
    const bootstrap = `<script nonce="orbit">window.opened=[];window.traces=[];
      window.acquireVsCodeApi=()=>({getState(){},setState(){},postMessage(message){
        if(message.type==='workflow-open-entry')window.opened.push(message);
        if(message.type==='workflow-trace'&&message.kind==='entry')window.traces.push(message);
      }});</script>`;
    const html = projectFrameHtml(app.url, 'Orbit', projectDir, 'light', 'orbit', locale);
    await page.route(shell, route => route.fulfill({ contentType: 'text/html', body: html.replace('</head>', bootstrap + '</head>') }));
    await page.goto(shell);
  } else {
    await page.goto(app.url);
  }
  const project = hosted ? page.frameLocator('#workflow-frame') : page;
  const board = project.frameLocator('#kanban-preview');
  const atlas = board.frameLocator('#atlas iframe');
  const el = id => board.locator('#' + id);
  const cell = id => board.locator(`[data-route="${id}"]`);
  const snapshot = async name => {
    if (screenshot) await page.screenshot({ path: screenshot + '.' + name + '.png' });
  };
  const waitIdle = () => board.locator('#one:enabled').waitFor({ timeout: 30000 });
  await board.locator('[data-route][data-status]').first().waitFor();
  await waitIdle();
  await snapshot('initial');
  assert.equal(await board.locator('html').getAttribute('lang'), locale);
  assert.equal(await board.locator('h1').innerText(), locale === 'en' ? 'Orbit Dispatch' : '星港调度台');
  assert.equal(await board.locator('[data-route]').count(), 9);
  assert.equal(await cell('kanban-kanban').getAttribute('data-status'), 'success');
  assert.equal(await atlas.locator('#berth').innerText(), 'A-07');
  assert.equal(await el('atlas').locator('iframe').getAttribute('sandbox'), 'allow-scripts');
  await el('port').selectOption('EMB');
  await waitIdle();
  assert.equal(await atlas.locator('#trips').innerText(), '2');
  const history = () => el('console').evaluate(async () => {
    const { entries } = window.steamHarnessKanban;
    return Promise.all(['planner', 'navigation'].map(async id => (await entries.workflow(id).list()).total));
  });
  assert.deepEqual(await history(), [0, 0], 'the automatic lookup is a call, not a saved run');
  await el('local').click();
  await waitIdle();
  await snapshot('local');
  assert.equal(await board.locator('[data-status=success][data-route]').count(), 4);
  assert.equal(calls.length, 0);
  assert.deepEqual(await history(), [2, 2]);
  await el('all').click();
  await waitIdle();
  await snapshot('all');
  assert.equal(calls.length, 6);
  assert.equal(context.pages().length, 1);
  assert.deepEqual(await history(), [5, 5]);
  assert.deepEqual(calls.map(call => /Caller: (\w+)/.exec(call.system)?.[1]).filter(Boolean), ['main', 'planner', 'captain']);
  assert.match(calls[2].system, /C-12/);
  assert.match(calls[3].system, /70/);
  assert.match(calls[5].system, /Pilot · 12 \+ 4 t/);
  const native = board.frameLocator('#native iframe');
  const trace = new TraceStore();
  trace.update([app.project]);
  const binding = trace.bind(app.project, 1, () => assert.fail('Embedded traces are read-only'));
  let dock;
  const traced = new Set();
  const opened = new Set();
  for (const id of ['kanban-kanban', 'kanban-workflow', 'workflow-kanban', 'workflow-workflow', 'workflow-bot', 'kanban-bot', 'bot-kanban', 'bot-workflow', 'bot-bot']) {
    await cell(id).click();
    assert.equal(await cell(id).getAttribute('data-status'), 'success', await el('output').innerText());
    const ref = JSON.parse(await el('payload').textContent());
    const [from, to] = id.split('-');
    await el('open').click();
    if (ref.kind === 'kanban') {
      assert.equal(ref.result.caller, 'main');
      await native.locator('#berth').filter({ hasText: 'C-12' }).waitFor();
    } else if (ref.kind === 'workflow') {
      assert.ok(ref.runId);
      await native.locator('#run-output').filter({ hasText: to === 'bot' ? 'Pilot' : 'C-12' }).waitFor();
    } else {
      assert.ok(ref.conversationId && ref.requestId);
      await native.locator('#message').waitFor();
      await native.locator('body').filter({ hasText: ref.result.prompt }).waitFor();
    }
    await snapshot(id);
    if (id === 'workflow-bot' || id === 'bot-bot') {
      const button = native.locator(from === 'bot' ? '.trace-message' : '#open-trace').last();
      const dialog = native.locator('dialog[open] .web-preview');
      if (hosted) {
        await button.click();
        await page.waitForFunction(n => window.traces.length > n, traced.size);
        const event = await page.evaluate(() => window.traces.at(-1));
        assert.equal(binding.receive(event), true);
        dock ??= trace.fork(app.project.uri + '#entry=main');
        dock.update([app.project], app.project);
        const state = dock.state();
        assert.equal(state.snapshot.project.entryId, ref.entry);
        assert.equal(state.status, 'snapshot');
        if (from === 'bot') {
          assert.equal(state.selection.sessionId, ref.conversationId);
          assert.equal(state.selection.messageId, ref.result.messageId);
        } else assert.equal(state.selection.runId, ref.runId);
        assert.ok(traceRows(state.snapshot, state.selection).some(row => row.lane === 'output'));
        assert.equal(await dialog.count(), 0);
        traced.add(from);
      } else if (from === 'bot') {
        await button.click();
        await dialog.filter({ hasText: 'report' }).waitFor();
        await native.locator('dialog[open] header button').click();
      } else assert.equal(await button.isVisible(), false);
    }
    if (from !== 'kanban') {
      const card = native.locator('.resource-card .resource-target');
      await card.waitFor();
      assert.equal(await card.isEnabled(), true, id);
      const icon=card.locator('img.entry-title-icon');
      await icon.waitFor();
      await icon.evaluate(image=>image.decode());
      const src=await icon.getAttribute('src');
      const entry = { kanban: 'atlas', workflow: 'navigation', bot: 'pilot' }[to];
      const registration = app.project.entries.find(item => item.entryId===entry);
      assert.equal(src,projectAvatarDataUrl(registration.projectCard ?? app.project.aggregateProjectCard,to));
      const content = native.locator('.entry-content');
      await content.waitFor();
      if(to==='kanban') {
        const inline = native.frameLocator('.entry-content iframe');
        await inline.locator('#berth').filter({hasText:'C-12'}).waitFor();
        assert.equal(await inline.locator('#trips').innerText(),'2');
        assert.equal(await content.locator('iframe').getAttribute('sandbox'),'allow-scripts');
      } else {
        await content.filter({hasText:to==='bot'?'Pilot · 12 + 4 t':'70'}).waitFor();
        assert.equal(await content.locator('textarea,input').count(),0);
      }
      const settingsRoundTrip = async () => {
        const initial = await native.locator('.entry-preview').getAttribute('data-record-id');
        const marker = crypto.randomUUID();
        await native.locator('html').evaluate((html,value)=>html.dataset.keepView=value,marker);
        // The workbench parks its webviews, then Studio sends its current model list on return.
        const shell = hosted ? page.locator('#workflow-frame') : page.locator('#app');
        await shell.evaluate(el=>el.style.visibility='hidden');
        await app.setHostUserSettings({agent:{...model.settings.agent,models:model.settings.agent.models.map(
          model=>({...model,name:'Refreshed offline model'}))}});
        await shell.evaluate(el=>el.style.visibility='');
        assert.match(await content.innerText(),/Pilot · 12 \+ 4 t/);
        await native.locator('.entry-preview [data-action=refresh]').click();
        await native.locator('.entry-preview [data-action=refresh]:enabled').waitFor();
        assert.equal(await native.locator('html').getAttribute('data-keep-view'),marker);
        assert.equal(await native.locator('.entry-preview').getAttribute('data-record-id'),initial);
        assert.match(await content.innerText(),/Pilot · 12 \+ 4 t/);
        assert.equal(await native.locator('#error:visible,.entry-failure').count(),0);
        assert.equal(await project.locator('#error:visible').count(),0);
        await app.setHostUserSettings(model.settings);
        assert.equal(calls.length,6);
      };
      if(id==='bot-bot') await settingsRoundTrip();
      await snapshot(id+'-preview');
      const toggle = native.locator('.entry-preview [data-action=inline]');
      const zoom = native.locator('.entry-preview [data-action=expand]');
      const size = () => content.evaluate(el => ({
        height: el.clientHeight, font: parseFloat(getComputedStyle(el.querySelector('.entry-body') ?? el).fontSize),
      }));
      const before = await size();
      assert.equal(await zoom.getAttribute('title'), locale === 'en' ? 'Enlarge preview' : '放大预览');
      await zoom.click();
      const enlarged = await size();
      assert.ok(enlarged.height > before.height, id + ': enlarging must visibly grow even short previews');
      if (to !== 'kanban') assert.ok(enlarged.font > before.font);
      assert.equal(await toggle.getAttribute('title'), locale === 'en' ? 'Collapse preview' : '收起预览');
      assert.equal(await zoom.getAttribute('title'), locale === 'en' ? 'Restore preview size' : '还原预览大小');
      await zoom.press('Enter');
      assert.deepEqual(await size(), before);
      const cardId = await native.locator('.resource-card').getAttribute('data-card-id');
      assert.equal(context.pages().length, 1);
      const openCard = async button => {
        const count = hosted ? await page.evaluate(() => window.opened.length) : 0;
        await button.click();
        if (!hosted) return;
        await page.waitForFunction(value => window.opened.length > value, count);
        return page.evaluate(() => window.opened.at(-1));
      };
      const nav = await openCard(card);
      if (hosted) {
        const hostReply = value => page.evaluate(data => window.dispatchEvent(new MessageEvent('message', {
          data: { type: 'workflow-host', ...data },
        })), value);
        assert.equal(nav.projectId, app.project.id);
        assert.equal(nav.entryId,entry);
        if(to==='workflow') assert.equal(nav.runId,cardId.slice(4));
        if(to==='bot') assert.equal(cardId,'bot:'+nav.conversationId+':'+nav.turnId);
        if(to==='kanban') assert.deepEqual(nav.params,{port:'EMB',tons:16});
        await verifyDestination(context,nav,to,id==='workflow-bot'?settingsRoundTrip:undefined);
        await hostReply({ entryOpened: { requestId: nav.requestId } });
        if (to === 'bot') {
          // The native Workflow channel and the Bot channel must report back to
          // their own card, not replace or pollute the outer board's status.
          await hostReply({ entryWorkbench: true });
          await project.locator('html[data-entry-workbench=true]').waitFor({ state: 'attached' });
          await native.locator('.entry-preview [data-action=refresh]').click();
          const workbench = await openCard(native.locator('.entry-preview [data-action=workbench]'));
          assert.equal(workbench.workbench, true);
          assert.equal(workbench.conversationId, nav.conversationId);
          const error = locale === 'en' ? 'Unable to open the resource.' : '无法打开此资源。';
          await hostReply({ entryOpened: { requestId: workbench.requestId, error } });
          const alert = native.locator('.entry-preview [role=alert]');
          await Promise.race([alert.waitFor(), project.locator('#error:visible').waitFor()]);
          assert.equal(await project.locator('#error:visible').count(), 0);
          assert.equal(await native.locator('#error:visible').count(), 0);
          assert.equal(await alert.innerText(), error);
          assert.match(await content.innerText(), /Pilot · 12 \+ 4 t/);
          const retry = await openCard(native.locator('.entry-preview [data-action=open-bot]'));
          await hostReply({ entryOpened: { requestId: retry.requestId, cancelled: true } });
          await alert.waitFor({ state: 'detached' });
        }
      } else {
        const pane=project.locator('.entry-pane');
        const tab=project.frameLocator('.entry-pane iframe');
        if (to==='kanban') await tab.frameLocator('#kanban-preview').locator('#berth').filter({hasText:'C-12'}).waitFor();
        if (to==='workflow') await tab.locator('#run-output').filter({hasText:'70'}).waitFor();
        if (to==='bot') await tab.getByText('Pilot · 12 + 4 t',{exact:true}).first().waitFor();
        await pane.locator('iframe[data-ready=true]').waitFor();
        assert.equal(await pane.locator('.entry-tabs .entry-title-icon').getAttribute('src'),src);
        const url = new URL(await pane.locator('iframe').getAttribute('src'));
        assert.equal(url.pathname,'/entries/'+entry+'/');
        if (to==='workflow') assert.equal(cardId,'run:'+url.searchParams.get('projectRun'));
        if (to==='bot') assert.equal(cardId.split(':')[1],url.searchParams.get('conversationId'));
        if(id==='workflow-bot') {
          await settingsRoundTrip();
          await tab.getByText('Pilot · 12 + 4 t',{exact:true}).first().waitFor();
        }
        await snapshot(id+'-beside');
        await pane.locator('[data-action=close-entry]').click();
        await pane.waitFor({state:'hidden'});
      }
      assert.equal(context.pages().length, 1);
      opened.add(id);
      await el('targetView').click();
      if (to === 'kanban') await native.locator('#berth').filter({ hasText: 'C-12' }).waitFor();
      if (to === 'workflow') {
        await native.locator('#run-output').filter({ hasText: '70' }).waitFor();
        const caller = from === 'bot' ? 'captain' : 'planner';
        assert.match(await native.locator('#run-output').innerText(), new RegExp(caller));
        if (ref.target) assert.equal(cardId, 'run:' + ref.target.runId);
      }
      if (to === 'bot') {
        await native.locator('body').filter({ hasText: 'Pilot · 12 + 4 t' }).waitFor();
        const chatId = await native.locator('meta[name="steamharness-conversation-view"]').getAttribute('content');
        assert.equal(cardId.split(':')[1],chatId);
      }
      assert.equal(await el('targetView').getAttribute('aria-pressed'), 'true');
    }
    await el('back').click();
    await board.locator('#native iframe').waitFor({ state: 'detached' });
    assert.equal(await project.locator('#error:visible').count(), 0);
  }
  const { sources, targets, action } = inventory.embeddedEntryCards;
  if (hosted) assert.deepEqual(traced, new Set(inventory.embeddedTrace.entries));
  binding.dispose();
  assert.equal(action, 'open');
  assert.deepEqual(opened, new Set(sources.flatMap(from => targets.map(to => `${from}-${to}`))));
  assert.equal(calls.length, 6);
  assert.deepEqual(await history(), [5, 5]);
  await page.setViewportSize({ width: 390, height: 800 });
  await project.locator('html').evaluate(html => html.dataset.theme = 'dark');
  await board.locator('html[data-theme=dark]').waitFor({ state: 'attached' });
  await snapshot('narrow');
  assert.ok(await el('console').evaluate(node => node.scrollWidth <= innerWidth));
  await el('port').selectOption('HAL');
  await waitIdle();
  await el('tons').selectOption('40');
  await waitIdle();
  assert.equal(await atlas.locator('#trips').innerText(), '2');
  assert.equal(await board.locator('[data-route][data-status=idle]').count(), 8);
  assert.equal(calls.length, 6);
  await app.setHostUserSettings({ agent: { models: [], permissionPolicy: 'workspace' } });
  await cell('kanban-bot').click();
  await el('one').click();
  await waitIdle();
  assert.equal(await cell('kanban-bot').getAttribute('data-status'), 'failed');
  assert.match(await el('output').innerText(), /模型授权|model access/);
  assert.equal(calls.length, 6);
  await app.setHostUserSettings(model.settings);
  await el('one').click();
  await waitIdle();
  assert.equal(await cell('kanban-bot').getAttribute('data-status'), 'success');
  assert.equal(calls.length, 7);
  assert.match(calls[6].prompt, /HAL.*40/);
  await el('open').click();
  await el('back').click();
  await board.locator('#native iframe').waitFor({ state: 'detached' });
  // Stop as the first Workflow starts, even if it finishes between two polls.
  await cell('kanban-workflow').evaluate(cell => {
    const observer = new MutationObserver(() => {
      if (cell.dataset.status !== 'running') return;
      observer.disconnect();
      document.getElementById('stop').click();
    });
    observer.observe(cell, { attributes: true, attributeFilter: ['data-status'] });
  });
  await el('all').click();
  await waitIdle();
  assert.equal(await cell('kanban-workflow').getAttribute('data-status'), 'aborted');
  assert.equal(await board.locator('[data-route][data-status=idle]').count(), 7);
  assert.equal(calls.length, 7);
  assert.deepEqual(errors, []);
  console.log('PASS', locale, hosted ? 'Studio Webview with native Bot and Workflow traces' : 'CLI Web with standalone trace preview', 'nine routes, six card links, native views, history, model access, retry and stop');
} catch (error) {
  if (page && screenshot) await page.screenshot({ path: screenshot + '.error.png' }).catch(() => {});
  for (const frame of page?.frames() ?? []) {
    console.error((await frame.locator('body').innerText({ timeout: 500 }).catch(() => '')).slice(0, 900));
  }
  throw error;
} finally {
  await browser?.close();
  await app?.close();
  await model.close();
  await rm(home, { recursive: true, force: true, maxRetries: 5 });
}
