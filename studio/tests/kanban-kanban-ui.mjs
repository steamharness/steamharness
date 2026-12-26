import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { register } from 'tsx/esm/api';
import { build } from 'esbuild';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import inventory from '../config/capabilities.json' with { type:'json' };

register();
const home = await mkdtemp(path.join(tmpdir(), 'kanban-kanban-ui-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.STEAMHARNESS_CLI_AUTH_DIR = path.join(home, 'auth');
const { startWebServer } = await import('../../cli/src/web/server.ts');
const projectDir = process.env.STEAMHARNESS_TEST_PROJECT || path.resolve(import.meta.dirname, '../examples/kanban-kanban');
const screenshot = process.env.STEAMHARNESS_BOARD_SCREENSHOT;
let app, browser, page;
const errors = [];
try {
  app = await startWebServer({projectDir, entryId:'main', dataDir:home, host:{surface:'editor'}});
  browser = await chromium.launch({headless:true, executablePath:process.env.STEAMHARNESS_TEST_CHROMIUM});
  const context = await browser.newContext({viewport:{width:1440,height:820}});
  page = await context.newPage(); page.setDefaultTimeout(12_000);
  page.on('pageerror',error => errors.push(error.message));
  page.on('console',message => { if (message.type() === 'error') console.error(message.text().slice(0,180)); });
  await page.goto(app.url);
  const root = page.frameLocator('#kanban-preview'), left = root.frameLocator('#first iframe'), right = root.frameLocator('#second iframe');
  const selected = (board, id) => board.locator(`[data-id="${id}"][aria-pressed=true]`).waitFor();
  const api = (fn,arg) => root.locator('body').evaluate(fn,arg);
  await selected(left,'UX-12');
  assert.equal(await root.locator('#first iframe').getAttribute('sandbox'),'allow-scripts');
  assert.deepEqual(await api(() => Object.keys(window.steamHarnessKanban.entries.kanban('tasks')).sort()),[...inventory.kanbanBoards].sort());
  const list = () => api(() => window.steamHarnessKanban.entries.kanban('tasks').instances());
  const waitForInstances = async predicate => {
    const until = Date.now() + 6000;
    do {
      const instances = await list();
      if (predicate(instances)) return instances;
      await new Promise(resolve => setTimeout(resolve, 80));
    } while (Date.now() < until);
    assert.fail(`Kanban instances did not converge: ${(await list()).length} visible`);
  };
  const [first] = await list();
  assert.deepEqual(first.methods.map(method => method.name), ['focusTask','selection']);
  assert.equal(await api(() => document.querySelector('#first iframe').contentDocument), null);
  assert.equal(await api(async () => {
    try { await window.steamHarnessKanban.entries.kanban('main').mount(document.body); } catch (e) {return e.code;}
  }), 'KANBAN_EMBED_CYCLE');
  assert.equal(await left.locator('body').evaluate(async () => {
    try { await window.steamHarnessKanban.entries.kanban('main').mount(document.body); } catch (e) {return e.code;}
  }), 'KANBAN_EMBED_CYCLE');
  await root.locator('[data-mode=two]').click();
  await selected(left,'UX-12'); await selected(right,'UI-14');
  const pair = await list();
  assert.equal(pair.length,2); assert.notEqual(pair[0].instanceId,pair[1].instanceId);
  assert.equal(await api(async (_, old) => {
    try { await window.steamHarnessKanban.entries.kanban('tasks').invoke(old,'selection'); } catch (e) {return e.code;}
  },first), 'KANBAN_METHOD_INSTANCE_UNAVAILABLE');
  await root.locator('#target').selectOption('1'); await root.locator('#task').selectOption('QA-06'); await root.locator('#focus').click();
  await selected(right,'QA-06'); await selected(left,'UX-12');
  await root.locator('#read').click();
  const actual = await api(async (_, targets) => Promise.all(targets.map(async target => (await window.steamHarnessKanban.entries.kanban('tasks').invoke(target,'selection')).id)),pair);
  assert.deepEqual(actual.sort(),['QA-06','UX-12']);
  if (screenshot) await page.screenshot({path:screenshot+'.compare.png'});
  await root.locator('[data-mode=preview]').click();
  await left.locator('[data-id=QA-06]').waitFor();
  assert.deepEqual(await list(),[],'a preview is not an addressable page');
  await root.locator('[data-mode=api]').click();
  await root.locator('#data').filter({hasText:'QA-06'}).waitFor();
  assert.equal(await root.locator('#views iframe').count(),0);
  assert.deepEqual(await list(),[]);
  assert.equal(await api(async () => (await window.steamHarnessKanban.entries.kanban('tasks').call('tasks.list')).tasks.length),7);
  assert.equal(await api(async () => (await window.steamHarnessKanban.entries.workflow('api').list()).total),0);
  assert.equal(await api(async () => {
    try { await window.steamHarnessKanban.entries.kanban('tasks').call('focusTask'); } catch (e) {return e.code;}
  }), 'KANBAN_METHOD_UNAVAILABLE');
  const tab = await context.newPage();
  const target = new URL('/entries/tasks/',app.url); target.hash = new URL(app.url).hash;
  await tab.goto(target.href);
  await tab.frameLocator('#kanban-preview').locator('[data-id="UX-16"]').waitFor({timeout:8000});
  const [standalone] = await waitForInstances(items => items[0]?.methods.length);
  assert.equal((await api((_, item) => window.steamHarnessKanban.entries.kanban('tasks').invoke(item,'focusTask',{id:'UX-16'}),standalone)).id,'UX-16');
  await selected(tab.frameLocator('#kanban-preview'),'UX-16');
  await tab.frameLocator('#kanban-preview').locator('body').evaluate(() => location.reload());
  await waitForInstances(items => items.length === 1 && items[0].instanceId !== standalone.instanceId && items[0].methods.length);
  await tab.close();
  await waitForInstances(items => items.length === 0);
  await root.locator('[data-mode=one]').click(); await selected(left,'UX-12');
  if (screenshot) await page.screenshot({path:screenshot+'.desktop.png'});
  await page.setViewportSize({width:390,height:760});
  await page.locator('html').evaluate(element => element.dataset.theme='dark');
  await left.locator('html[data-theme=dark]').waitFor({state:'attached'});
  assert.ok(await api(() => document.body.scrollWidth <= innerWidth));
  if (screenshot) await page.screenshot({path:screenshot+'.mobile.png'});
  await page.setViewportSize({width:1360,height:800});
  await left.locator('body').evaluate(async body => {
    const container = document.createElement('div'); container.id = 'native'; container.style.height = '480px'; body.prepend(container);
    window.nested = await window.steamHarnessKanban.entries.workflow('api').mount(container);
  });
  const native = left.frameLocator('#native iframe');
  await native.locator('#app[data-connection=connected]').waitFor();
  const [before] = await list();
  await api(async body => {
    const element = document.createElement('div'); body.append(element);
    window.secondary = await window.steamHarnessKanban.entries.kanban('tasks').mount(element);
  });
  await waitForInstances(items => items.length === 2);
  await context.setOffline(true);
  await native.locator('#app[data-connection=disconnected]').waitFor();
  await api(() => window.secondary.dispose());
  await context.setOffline(false);
  await native.locator('#app[data-connection=connected]').waitFor();
  await waitForInstances(items => items.length === 1 && items[0].instanceId === before.instanceId);
  await left.locator('body').evaluate(() => window.nested.dispose());
  assert.equal((await api((_, target) => window.steamHarnessKanban.entries.kanban('tasks').invoke(target, 'selection'),before)).id,'UX-12');
  for (const framework of ['vue', 'react']) {
    const contents = `import {BoardView} from './adapters/${framework}.js';
      const root = document.getElementById('first');
      const props = {entryId:'tasks',taskId:'UI-09'};
      ${framework === 'vue' ? `import {createApp} from 'vue';
      const app = createApp(BoardView, props); app.mount(root);` : `import {createRoot} from 'react-dom/client'; import {createElement, StrictMode} from 'react';
      const app = createRoot(root); app.render(createElement(StrictMode, null, createElement(BoardView, props)));`}
      window.unmount = () => app.unmount();`;
    const bundle = await build({ stdin:{contents,resolveDir:path.resolve(import.meta.dirname,'../examples/kanban-kanban')},
      bundle:true, write:false, format:'esm', platform:'browser' });
    await page.route('**/board.js', route => route.fulfill({contentType:'text/javascript',body:bundle.outputFiles[0].text}), {times:1});
    await page.reload();
    await selected(left,'UI-09');
    await waitForInstances(items => items.length === 1);
    await api(() => window.unmount());
    await left.owner().waitFor({state:'detached'});
    await waitForInstances(items => items.length === 0);
    console.log(`PASS ${framework} mount, selection and cleanup`);
  }
  assert.deepEqual(errors,[]);
  console.log('PASS embedded views, instance routing, cycle rejection, disposal, no-page call, standalone tab refresh, nested Workflow, reconnect, dark and narrow layouts');
} catch (error) {
  console.error(errors);
  for (const frame of page?.frames() ?? []) console.error((await frame.locator('body').innerText({timeout:1000}).catch(() => '')).slice(0,300));
  throw error;
} finally {
  await browser?.close(); await app?.close(); await rm(home,{recursive:true,force:true});
}
