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
  const source={uri:'file:///source',name:'Research',path:'/source',projectType:'bot',projectId:crypto.randomUUID(),kind:'folder',distribution:'source',lastOpened:10};
  source.entries=[{entryId:'main',name:'Research',type:'bot',primary:true},{entryId:'build',name:'Build',type:'workflow'}];
  const release={...source,uri:'file:///release',path:'/release',distribution:'release',lastOpened:1};
  const folder={...source,uri:'file:///review.code-workspace',name:'Reviewer',path:'/Documents/Project',kind:'workspace',managed:true,distribution:undefined};
  const state={recent:[source,release,folder],windows:[],platform:false,notices:[],notificationUnread:false,canCreate:false};
  const groups=[{key:'project',uris:[source.uri,release.uri],projectId:source.projectId,entryId:'main',sessions:[
    {id:first,title:'Review the proposal',updatedAt:Date.now(),status:'running',executingUri:release.uri},
    {id:second,title:'IM discussion',im:true,updatedAt:Date.now()-120000}]},
    {key:'instance',uris:[folder.uri],projectId:source.projectId,entryId:'main',sessions:[{id:third,title:'Update documents',status:'waiting',updatedAt:1}]}];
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
    await page.locator('.lp-chat-composer textarea').fill('Draft');
    assert.equal(await page.locator('.lp-chat-live .lp-chat-link').count(), 2);
    assert.equal(await page.locator('.lp-chat-toggle').count(), 2);
    assert.equal(await page.locator('.lp-chat-toggle strong').first().textContent(), 'Research');
    assert.deepEqual(await page.evaluate(() => actions), []);
    if (process.env.STUDIO_CHAT_TEST_SCREENSHOT && lang === 'zh-cn') { await page.screenshot({ path: process.env.STUDIO_CHAT_TEST_SCREENSHOT }); }
    await page.locator('.lp-chat-choose').click();
    await page.locator('.lp-choice').filter({ hasText: 'Reviewer' }).click();
    assert.equal(await page.evaluate(() => actions.find(a => a[0] === 'draft')?.[2]), 'Draft');
    await page.locator('.lp-chat-live .lp-chat-link').filter({ hasText: 'Research' }).click();
    await page.locator('.lp-chat-workspace').click();
    assert.equal(await page.evaluate(() => actions.at(-1)[1]), 'file:///release');
    await page.locator('#lp-tab-library').click();
    await page.locator('#lp-tab-chats').click();
    assert.equal(await page.evaluate(() => actions.filter(a => a[0] === 'mount').length), 2);
    await page.locator('.lp-chat-rail input').fill('IM discussion');
    assert.equal(await page.locator('.lp-chat-link').count(), 1);
    assert.equal(await page.locator('.lp-chat-group .lp-chat-link + button').count(), 0);
    await page.locator('.lp-chat-rail input').fill('');
    await page.evaluate(() => libraryDetail());
    await page.locator('[data-key="chat:file:///review.code-workspace"]').click();
    await page.locator('#lp-tab-chats[aria-selected=true]').waitFor();
    await page.locator('.lp-chat-live [aria-current=true]').filter({hasText:'Reviewer'}).waitFor();
    await page.addStyleTag({ content: `body{--vscode-foreground:#e2e2e2;--vscode-descriptionForeground:#b0b0b0;--vscode-sideBar-background:#222;--vscode-editor-background:#191919}` });
    assert.equal(await page.locator('.lp-chat-live [aria-current=true]').count(), 1);
    await page.evaluate(() => addCopy());
    await page.locator('.lp-chat-path').filter({hasText:'/team/other'}).waitFor();
    assert.equal(await page.locator('.lp-chat-path').count(), 3);
    await page.setViewportSize({width: 520, height: 680});
    await page.locator('.lp-chat-live .lp-chat-link').filter({hasText:'Reviewer'}).click();
    await page.locator('.lp-chat-workspace').waitFor();
    assert.equal(await page.locator('.lp-chat-rail').isVisible(), false);
    assert.equal(await page.locator('.lp-chat-head > button').getAttribute('aria-expanded'), 'false');
    await page.evaluate(() => resetOwner());
    assert.equal(await page.evaluate(() => actions.at(-1)[0]), 'dispose');
    assert.deepEqual(errors, []);
    await page.evaluate(() => stopChat()); await page.close();
  }
} finally { await browser.close(); }
