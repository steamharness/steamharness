import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';

const kernel = fileURLToPath(new URL('../upstream/vscode/', import.meta.url));
const icons = fileURLToPath(new URL('../node_modules/@vscode/codicons/dist/codicon.css', import.meta.url));
const bundle = await build({ stdin: { resolveDir: kernel, contents: `
  import './src/vs/workbench/browser/media/studioLaunchpad.css';
  import '${icons}';
  import { StudioLaunchpadView } from './src/vs/workbench/browser/studioLaunchpadView.ts';
  import { Emitter, Event } from './src/vs/base/common/event.ts';
  const events=window.actions=[], first=crypto.randomUUID(), second=crypto.randomUUID(), third=crypto.randomUUID();
  const source={uri:'file:///source',name:'Research',path:'/source',projectType:'bot',projectId:crypto.randomUUID(),kind:'folder',distribution:'source',version:'1.0.0',lastOpened:10};
  source.entries=[{entryId:'main',name:'Research',type:'bot',primary:true},{entryId:'build',name:'Build',type:'workflow'}];
  const release={...source,uri:'file:///release',path:'/release',distribution:'release',lastOpened:1};
  const folder={...source,uri:'file:///review.code-workspace',name:'Reviewer',path:'/Documents/Project',kind:'workspace',managed:true,distribution:undefined,pinnedAt:100};
  const assistant={...source,uri:'file:///assistant',name:'Assistant',projectId:crypto.randomUUID(),builtin:true,entries:undefined};
  const state={recent:[source,release,folder],builtinProjects:[assistant],windows:[],platform:false,notices:[],notificationUnread:false,canCreate:false};
  const groups=[{key:'project',uris:[source.uri,release.uri],projectId:source.projectId,entryId:'main',sessions:[
    {id:first,title:'Review the proposal',updatedAt:Date.now(),status:'running',executingUri:release.uri},
    {id:second,title:'IM discussion',im:true,updatedAt:Date.now()-120000}]},
    {key:'instance',uris:[folder.uri],projectId:source.projectId,entryId:'main',sessions:[{id:third,title:'Update documents',status:'waiting',updatedAt:1}]},
    {key:'assistant',uris:[assistant.uri],projectId:assistant.projectId,entryId:'main',sessions:[]}];
  const commands={async executeCommand(id){if(id==='studio.internalListBotChats')return {groups,blocked:[]};}};
  const botChats={localUri:p=>p.uri, workspace:(p,entry,id)=>events.push(['workspace',p.uri,entry,id]),
    keys:{createScoped(){return {dispose(){}};}},webviews:{createWebviewElement(){
      const emitter=new Emitter(); let id;
      return {setContextKeyService(){}, onFatalError:Event.None,onDidDispose:Event.None,onMessage:emitter.event,
        mountTo(surface){ const input=JSON.parse(this.state);events.push(['mount',input.uri]);id=input.conversationId||crypto.randomUUID();
          queueMicrotask(()=>emitter.fire({message:{type:'workflow-bot-chat',id}})); },
        postMessage({botChat:b}){events.push([b.action,b.id,b.text]);if(b.action==='open')id=b.id;
          if(b.action==='new')id=crypto.randomUUID();queueMicrotask(()=>emitter.fire({message:{type:'workflow-bot-chat',id,flushed:b.requestId}}));},
        dispose(){emitter.dispose();events.push(['dispose']);}};}},views:{async resolve(){}}};
  const view=new StudioLaunchpadView(document.documentElement.lang,{botChats, hoverService:{setupDelayedHover:()=>({dispose(){}})}}, {}, commands, {warn:msg=>events.push(['warn',msg])});
  document.body.append(view.element);view.update(state);window.resetOwner=()=>view.update({...state,account:{workspaceOwner:'changed'}});
  window.libraryDetail=()=>view.select('library',folder.uri);
  window.addCopy=()=>{const other={...source,uri:'file:///team/other',path:'/team/other',projectId:crypto.randomUUID()};
    groups.push({key:'other',uris:[other.uri],projectId:other.projectId,entryId:'main',sessions:[]});view.update({...state,recent:[...state.recent,other]});};
  window.stopChat=()=>view.dispose();
` }, tsconfig: `${kernel}src/tsconfig.json`, bundle: true, write: false, platform: 'browser', format: 'iife', outdir: 'unused', loader: { '.ttf': 'dataurl', '.woff2': 'dataurl' } });
const browser = await chromium.launch({ headless: true, executablePath: process.env.STUDIO_START_TEST_BROWSER_PATH });
try {
  for (const lang of ['zh-cn', 'en']) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 780 } });
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
    await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html', body: `<!DOCTYPE html><html lang="${lang}"><body class="monaco-workbench studio-launchpad-window"></body></html>` }));
    await page.goto('http://localhost/');
    await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.css')).text });
    await page.addStyleTag({ content: `body{--vscode-foreground:#303030;--vscode-descriptionForeground:#6c7075;--vscode-editor-background:white;--vscode-sideBar-background:#f7f8fb;--vscode-textLink-foreground:#006bca;--vscode-charts-green:#1a914c;--vscode-editorWarning-foreground:#bc7317}` });
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith('.js')).text });
    assert.equal(await page.locator('[role=tab]').last().getAttribute('data-tab'), 'chats');
    await page.locator('#lp-tab-chats').click();
    const rail = page.locator('.lp-chat-rail'), list = rail.locator('.lp-index-projects');
    const variant = uri => list.locator('.lp-index-row[data-uri="file:///' + uri + '"]');
    const current = () => rail.locator('.lp-index-line:has(> .lp-chat-history) > .lp-index-row');
    const query = rail.locator('input');
    await list.locator('.lp-variants-toggle').waitFor();
    assert.equal(await page.locator('.lp-chat-head, .lp-chat-body select').count(), 0);
    assert.equal(await rail.locator('.lp-chat-link').count(), 0);
    assert.equal(await rail.locator('.lp-index-builtin .lp-section-toggle').getAttribute('aria-expanded'), 'false');
    assert.equal(await list.locator('.lp-variants-toggle .lp-project-name').textContent(), 'Research');
    await query.fill('IM discussion');
    assert.equal(await rail.locator('.lp-chat-link').count(), 0, 'search must not reveal histories before choosing a copy');
    await query.fill('');
    await list.locator('.lp-variants-toggle').click();
    assert.deepEqual(await list.locator('.lp-index-children .lp-index-row').evaluateAll(rows => rows.map(r => r.dataset.uri)), ['file:///source','file:///release']);
    assert.equal(await variant('release').locator('.lp-index-dot-running').count(), 1);
    assert.equal(await variant('source').locator('.lp-index-dot-running').count(), 0);
    assert.equal(await rail.locator('.lp-chat-link').count(), 0);
    await variant('source').click();
    assert.equal(await current().getAttribute('data-uri'), 'file:///source');
    assert.equal(await rail.locator('.lp-chat-link').count(), 2);
    await variant('release').click();
    assert.equal(await current().getAttribute('data-uri'), 'file:///release');
    assert.equal(await rail.locator('.lp-chat-history').count(), 1);
    assert.deepEqual(await page.evaluate(() => actions), []);
    if (process.env.STUDIO_CHAT_TEST_SCREENSHOT && lang === 'zh-cn') { await page.screenshot({ path: process.env.STUDIO_CHAT_TEST_SCREENSHOT }); }
    await page.locator('.lp-chat-composer textarea').fill('Draft');
    await page.locator('.lp-chat-choose').click();
    assert.equal(await page.evaluate(() => actions.find(a => a[0] === 'draft')?.[2]), 'Draft');
    assert.equal(await page.evaluate(() => actions.find(a => a[0] === 'mount')[1]), 'file:///release');
    await variant('source').click();
    await rail.getByText('Review the proposal', {exact:true}).click();
    assert.equal(await current().getAttribute('data-uri'), 'file:///release');
    await page.locator('.lp-chat-workspace').click();
    assert.equal(await page.evaluate(() => actions.at(-1)[1]), 'file:///release');
    await page.locator('#lp-tab-library').click();
    await page.locator('#lp-tab-chats').click();
    assert.equal(await page.evaluate(() => actions.filter(a => a[0] === 'mount').length), 2);
    await page.locator('.lp-chat-rail input').fill('IM discussion');
    assert.equal(await page.locator('.lp-chat-link').count(), 1);
    assert.equal(await page.locator('.lp-chat-history .lp-chat-link + button').count(), 0);
    await page.locator('.lp-chat-rail input').fill('');
    await rail.locator('.lp-index-pinned .lp-index-row').click();
    assert.equal(await rail.locator('.lp-chat-link').count(), 1);
    assert.equal(await current().getAttribute('data-uri'), 'file:///review.code-workspace');
    await page.evaluate(() => libraryDetail());
    await page.locator('[data-key="chat:file:///review.code-workspace"]').click();
    await page.locator('#lp-tab-chats[aria-selected=true]').waitFor();
    await rail.locator('.lp-chat-link[aria-current=true]').filter({hasText:'Update documents'}).waitFor();
    await page.addStyleTag({ content: `body{--vscode-foreground:#e2e2e2;--vscode-descriptionForeground:#b0b0b0;--vscode-sideBar-background:#222;--vscode-editor-background:#191919}` });
    assert.equal(await rail.locator('.lp-chat-link[aria-current=true]').count(), 1);
    await page.evaluate(() => addCopy());
    await variant('team/other').waitFor();
    assert.equal(await variant('team/other').locator('.lp-variant-location').textContent(), 'other');
    await variant('team/other').click();
    assert.equal(await rail.locator('.lp-chat-link').count(), 0);
    await variant('review.code-workspace').click();
    await page.setViewportSize({width: 520, height: 680});
    await rail.locator('.lp-chat-link').filter({hasText:'Update documents'}).click();
    await rail.waitFor({state:'hidden'});
    const toggle=page.locator('.lp-navigation [aria-controls="lp-chat-rail"]');
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    await toggle.click(); await rail.waitFor();
    await page.evaluate(() => resetOwner());
    assert.equal(await page.evaluate(() => actions.at(-1)[0]), 'dispose');
    assert.equal(await rail.locator('.lp-chat-link').count(),0);
    assert.deepEqual(errors, []);
    await page.evaluate(() => stopChat()); await page.close();
  }
} finally { await browser.close(); }
