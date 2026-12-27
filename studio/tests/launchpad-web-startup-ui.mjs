// Measure the actual Web Launchpad and its open action with deterministic host latency.
// An optional previous studioWebLaunchpad.ts runs the identical fixture for comparison.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';

const kernel = fileURLToPath(new URL('../upstream/vscode/', import.meta.url));
const previous = process.env.STUDIO_TEST_BASELINE_WEB_LAUNCHPAD;
const bundle = await build({ stdin: { resolveDir: kernel, contents: `
import { StudioWebLaunchpad } from './src/vs/workbench/browser/studioWebLaunchpad.ts';
import { Emitter, Event } from './src/vs/base/common/event.ts';
import { URI } from './src/vs/base/common/uri.ts';
import { InMemoryStorageService } from './src/vs/platform/storage/common/storage.ts';
const changes = new Emitter(), calls = window.calls = [], delay = ms => new Promise(r => setTimeout(r, ms));
const authority = 'fixture', folder = uri => URI.from({scheme:'vscode-remote',authority,path:uri});
const known = {uri:'file:///known',kind:'folder',label:'Known Bot',lastOpened:1,projectType:'bot',distribution:'source',artwork:{},projectName:'Known Bot'};
const bot = {uri:'file:///folder-bots/reviewer.code-workspace',kind:'workspace',managed:true,name:'Reviewer',parentUri:known.uri,path:'/known',projectType:'bot'};
const start = {state:{platform:true,canCreate:true,recent:[known,{uri:bot.uri,kind:'workspace',managed:true,label:'Instance',lastOpened:1785000000000}]},onDidChange:changes.event,setVisible(){}};
window.otherState = () => { start.state.busy = !start.state.busy; changes.fire(); };
const notices = {onDidChange:Event.None,list:()=>[],hasUnread:()=>false,refresh(){}};
const commands = {onDidExecuteCommand:Event.None,async executeCommand(id,arg,record,pinned) {
  calls.push([id,arg]);
  if(id==='studio.internalSetLibraryPinned') {
    if(arg!==null || record.uri!==known.uri) throw Error('Pin was not addressed to the host history record');
    known.pinnedAt=pinned?1:undefined; changes.fire(); return true;
  }
  if(id==='studio.internalGetAccountMenuState') return {status:'signed-out',hasAccount:false};
  if(id==='studio.internalListBuiltinProjects') return {projects:[]};
  if(id==='studio.listLibraryExtraProjects') { await delay(60); return {projects:[bot],hiddenUris:['file:///hidden.code-workspace']}; }
  if(id==='studio.internalDetectProjectTypes') { await delay(350); window.detectionDone=performance.now(); return arg.map(uri=>({...known,uri,projectName:uri.endsWith('unknown')?'Discovered Bot':'Known Bot'})); }
  if(id==='studio.internalReadLibraryActivity'||id==='studio.listFolderBotActions') return [];
}};
const history={onDidChangeRecentlyOpened:Event.None,async getRecentlyOpened(){return {workspaces:[{folderUri:folder('/unknown')},{workspace:{configPath:folder('/hidden.code-workspace'),id:'hidden'}}]};}};
const files={async stat(){return {isDirectory:true};}};
const host={async openWindow(entries){window.openedAt=performance.now();window.opened=entries[0].folderUri.path;}};
const notify={error(e){throw e;}}, hover={setupDelayedHover:()=>({dispose(){}})};
window.previous=${!!previous};
const ui=new StudioWebLaunchpad(authority,notices,start,{mainContainer:document.querySelector('main'),getContainer(){return undefined;}},commands,host,{}, {},files,history,{getUriLabel:u=>u.path},notify, {}, {}, {},hover,{}, {webviews:{},views:{}}, {},new InMemoryStorageService(), {});
if(!window.previous)document.querySelector('#lp-tab-library').click();
window.stop=()=>ui.dispose();
` }, tsconfig: `${kernel}src/tsconfig.json`, bundle:true, write:false, platform:'browser', format:'iife', loader:{'.css':'empty'},
  plugins: previous ? [{name:'baseline',setup(b){b.onLoad({filter:/studioWebLaunchpad\.ts$/},async () => ({loader:'ts',contents:await readFile(previous,'utf8')}));}}] : [] });
const js = bundle.outputFiles[0].text;
const browser = await chromium.launch({headless:true,executablePath:process.env.STUDIO_START_TEST_BROWSER_PATH});
try {
  const page = await browser.newPage();
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.route('http://launchpad.test/**', route => route.request().url().endsWith('main.js') ? route.fulfill({contentType:'application/javascript',body:js})
    : route.fulfill({contentType:'text/html',body:'<!doctype html><main></main><script src="/main.js"></script>'}));
  await page.addInitScript(() => {
    window.phases=[];
    new MutationObserver(() => {
      const cards=[...document.querySelectorAll('.lp-library-card')];
      if (cards.some(card=>/hidden\.code-workspace|^unknown$/u.test(card.querySelector('.lp-project-name')?.textContent)) || document.querySelector('.lp-empty')) window.phases.push('incorrect');
      const card=cards.find(b=>b.querySelector('.lp-project-name')?.textContent==='Known Bot' && b.querySelector('.lp-card-tags small')?.textContent==='Bot');
      if(card && !window.firstCard) requestAnimationFrame(()=>{if(window.firstCard)return;window.firstCard=performance.now();card.click();document.querySelector('.lp-detail-actions button[data-key^="run:"]').click();});
    }).observe(document,{subtree:true,childList:true});
  });
  for(const scenario of ['cold','reload']) {
    if(scenario==='cold') await page.goto('http://launchpad.test/'); else await page.reload();
    await page.waitForFunction(()=>window.openedAt && window.detectionDone && document.querySelector('.lp-index-row[data-key$="/unknown"]'),{},{timeout:10000});
    const metrics=await page.evaluate(()=>({first:Math.round(firstCard),open:Math.round(openedAt),done:Math.round(detectionDone),opened,phases,
      inspected:calls.filter(([id])=>id==='studio.internalDetectProjectTypes').map(([,args])=>args)}));
    assert.equal(metrics.opened,'/known'); assert.deepEqual(metrics.phases,[]);
    if(!previous){assert.ok(metrics.open<metrics.done,JSON.stringify(metrics));assert.deepEqual(metrics.inspected,[['file:///unknown']]);
      await page.evaluate(()=>{otherState();otherState();});await page.waitForTimeout(180);
      assert.equal(await page.evaluate(()=>calls.filter(([id])=>id==='studio.internalDetectProjectTypes').length),1);
      assert.equal(await page.locator('.lp-library-title:visible,.lp-back-library').count(),0);
      await page.locator('.lp-titlebar .lp-index-host .lp-tool').click();
      await page.locator('[data-key="index:vscode-remote://fixture/known"]').hover();
      await page.locator('[data-key="pin:vscode-remote://fixture/known"]').click();
      const pins=page.locator('.lp-index-pinned'); await pins.getByRole('button',{name:'Known Bot',exact:true}).waitFor();
      await pins.getByRole('button',{name:'Unpin: Known Bot',exact:true}).click(); await pins.waitFor({state:'detached'});
      const instance = page.locator('[data-key="index:vscode-remote://fixture/folder-bots/reviewer.code-workspace"]');
      if (!await instance.isVisible()) await page.locator('.lp-index-toggle').first().click();
      await instance.click();
      const opened = await page.evaluate(() => new Date(1785000000000).toLocaleString('en'));
      await page.locator('.lp-detail-facts').getByText(opened,{exact:true}).waitFor();
    }
    console.log(`${scenario}: first correct card ${metrics.first} ms; verified open ${metrics.open} ms; slow declaration finished ${metrics.done} ms`);
  }
  assert.deepEqual(errors,[]);
} finally { await browser.close(); }
