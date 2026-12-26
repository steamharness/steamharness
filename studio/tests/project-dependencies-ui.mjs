import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import { settingsFixture, settingsThemeCss } from './settings-ui-fixture.mjs';
import { fixture, contract } from './helpers/project-dependencies.mjs';

const extension = new URL('../extensions/studio-workstation/',import.meta.url);
const [js,css,zhBundle,icons,font] = await Promise.all(['dist/account-ui.js','dist/account-ui.css','l10n/bundle.l10n.zh-cn.json',
  'dist/codicons/codicon.css','dist/codicons/codicon.ttf'].map(file => readFile(new URL(file,extension),file.endsWith('.ttf') ? undefined : 'utf8')));
const iconCss = icons.replace(/url\([^)]+\)/g,`url(data:font/ttf;base64,${font.toString('base64')})`);
const output = new URL('../.studio/dependencies-ui/',import.meta.url);
await mkdir(output,{recursive:true});
const browser = await chromium.launch({headless:true,executablePath:process.env.STEAMHARNESS_TEST_CHROMIUM});
const cleanup = [];
try {
  for (const language of ['zh-cn','en']) {
    const zh = language === 'zh-cn';
    const {manager,caller,first,second,store} = await fixture(fn=>cleanup.push(fn));
    await second.save({exports:contract('read'),name:'<b>Other copy</b>'});
    const page = await browser.newPage({viewport:{width:1160,height:850}});
    const errors = [];
    page.setDefaultTimeout(5000);
    page.on('pageerror',error=>errors.push(error.message));
    await page.route('**/*',route=>route.abort());
    await page.setContent(`<!doctype html><html lang="${language}"><head><style>${settingsThemeCss(zh?'light':'dark')}${iconCss}${css}</style></head>
      <body data-platform="true"><main id="account-app"></main><script id="studio-localization" type="application/json">${JSON.stringify({locale:language,bundle:zh?JSON.parse(zhBundle):{}}).replace(/</g,'\\u003c')}</script></body></html>`);
    await page.evaluate(()=>{
      window.messages=[];
      window.acquireVsCodeApi=()=>({postMessage:message=>window.messages.push(message),setState(){}});
    });
    await page.addScriptTag({content:js});
    const send = (type,state)=>page.evaluate(data=>window.dispatchEvent(new MessageEvent('message',{data})),{type,state});
    const publish = async () => send('settings-dependencies',await manager.snapshot());
    const pane = page.locator('#settings-project-dependencies');
    const click = label => pane.getByRole('button',{name:label,exact:true}).click();
    const commit = async () => {
      const request = await page.evaluate(()=>window.messages.filter(item=>item.type==='settings-dependencies').at(-1));
      assert.ok(request && !JSON.stringify(request).includes('file:'));
      assert.equal(await manager.edit(request,()=>true),true);
      await publish();
    };
    await send('settings',{...settingsFixture(language),projectDependencies:true});
    await page.locator('[data-section="project-dependencies"]').click();
    await publish();
    assert.equal(await page.locator('#settings-title').textContent(),zh?'项目依赖':'Project dependencies');
    await click(zh?'选择副本':'Choose a copy');
    const select = copy => pane.getByRole('radio').filter({visible:true}).locator('..').filter({hasText:copy.directory}).getByRole('radio');
    assert.equal(await select(second).isDisabled(),true);
    assert.equal(await pane.locator('b').count(),0);
    const bind = zh?'绑定并授权':'Bind and authorize';
    assert.equal(await pane.getByRole('button',{name:bind}).isDisabled(),true);
    await select(first).check();
    const capture = name=>page.screenshot({path:fileURLToPath(new URL(`${language}-${name}.png`,output))});
    await capture('choose');
    await click(bind); await commit();
    assert.equal((await manager.resolve(caller,'inventory')).directory,first.directory);
    await first.save({exports:contract('read','call','readAllHistory')});
    await caller.save({imports:{inventory:contract('read','call','readAllHistory')}});
    await publish();
    assert.equal(await pane.locator('.dependency-added').textContent(),'+ read');
    await click(zh?'确认新增权限':'Authorize new permissions'); await commit();
    assert.equal(await pane.locator('.dependency-status').getAttribute('data-status'),'bound');
    const historySwitch=pane.getByRole('switch',{name:zh?'读取此副本中 stock 的其他本地历史（不含 IM）':'Read other local history for stock on this copy (excluding IM)'});
    assert.equal(await historySwitch.isChecked(),false);
    await historySwitch.check();await commit();
    assert.equal(await historySwitch.isChecked(),true);
    assert.ok(await historySwitch.evaluate(input=>input.offsetWidth===36 && input.closest('label').offsetHeight<=48));
    assert.ok((await manager.resolve(caller,'inventory')).grant.entries.stock.allow.includes('readAllHistory'));
    await capture('history');
    await page.setViewportSize({width:390,height:820});
    assert.ok(await historySwitch.evaluate(input=>input.offsetWidth===36 && input.closest('label').offsetHeight<=100));
    assert.ok(await pane.evaluate(node=>node.scrollWidth<=node.clientWidth));
    await capture('history-narrow');
    await page.setViewportSize({width:1160,height:850});
    await historySwitch.uncheck();await commit();
    assert.equal(await historySwitch.isChecked(),false);
    await caller.save({imports:{inventory:contract('call')}});
    await publish();
    await page.setViewportSize({width:390,height:820});
    await click(zh?'更换副本':'Change copy');
    await select(store).check();
    assert.ok(await pane.evaluate(node=>node.scrollWidth<=node.clientWidth));
    await capture('narrow');
    await click(zh?'换绑并授权':'Change and authorize'); await commit();
    assert.equal((await manager.resolve(caller,'inventory')).directory,store.directory);
    await click(zh?'撤销授权':'Revoke access'); await commit();
    assert.equal(await manager.resolve(caller,'inventory'),undefined);
    assert.equal(await pane.locator('.dependency-status').getAttribute('data-status'),'unbound');
    assert.deepEqual(errors,[]);
    await page.close();
    console.log('PASS',language,'settings: choose, bind, review, change, revoke, narrow layout');
  }
} finally {
  await browser.close();
  for (const cleanupProject of cleanup) await cleanupProject();
}
