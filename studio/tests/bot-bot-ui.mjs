import { openPresentedEntry } from './helpers/open-presented-entry.mjs';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {register} from 'tsx/esm/api';
import {chromium} from '../upstream/vscode/node_modules/playwright/index.mjs';

register();
const home = await mkdtemp(path.join(tmpdir(),'bot-bot-ui-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.STEAMHARNESS_CLI_AUTH_DIR = path.join(home,'auth');
const {startWebServer} = await import('../../cli/src/web/server.ts');
const {offlineModel} = await import('../../cli/src/__tests__/offline-model.ts');
const projectDir = process.env.STEAMHARNESS_TEST_PROJECT || path.resolve(import.meta.dirname,'../examples/bot-bot');
const screenshot = process.env.STEAMHARNESS_BOARD_SCREENSHOT;
const requests = [],results = [],errors = [];
const model = await offlineModel(body => {
  const index = body.messages.findLastIndex(item=>item.role==='user');
  const prompt = JSON.stringify(body.messages[index]?.content);
  const result = body.messages.slice(index+1).find(item=>item.role==='tool');
  const tools = body.tools?.map(tool=>tool.function) ?? [];
  if (tools.some(tool=>tool.name==='confirm_wording')) {
    if (result) return '定稿已确认。';
    if (prompt.includes('定稿')) return {tool:'confirm_wording',args:{text:'周五上午开放报名。'}};
    return prompt.includes('继续') ? '建议保留明确的答复时间。' : '建议改为：我们将在明天中午前答复。';
  }
  if (result) {
    const output=JSON.stringify(result.content);results.push(output);
    if(output.includes('waiting_for_input')) return '请打开审阅会话确认定稿。';
    if(prompt.includes('后台')) return '审阅已提交，可在卡片中查看进度。';
    return '审阅意见：把答复时间写具体。';
  }
  requests.push(tools);
  const tool = prompt.includes('后台') ? 'send_review' : prompt.includes('继续') ? 'continue_review' : 'ask_reviewer';
  return {tool,args:{text:prompt.includes('定稿')?'确认定稿：周五上午开放报名。':prompt.includes('继续')?'继续审阅：明天中午前答复。':'审阅：我们将尽快回复。'}};
});
model.settings.agent.permissionPolicy = 'workspace';
let app,browser,page;
try {
  app = await startWebServer({projectDir,entryId:'assistant',dataDir:home,host:{surface:'editor',userSettings:model.settings}});
  browser = await chromium.launch({headless:true,executablePath:process.env.STEAMHARNESS_TEST_CHROMIUM});
  const context = await browser.newContext({viewport:{width:1160,height:780}});
  context.setDefaultTimeout(14000);
  page = await context.newPage();page.on('pageerror',error=>errors.push(error.message));
  await page.goto(app.url);
  const send = async text => {const input = page.locator('#message');await input.fill(text);await input.press('Enter');};
  const cards = page.locator('.resource-card[data-card-id^="bot:"]');
  const id = index => cards.nth(index).getAttribute('data-card-id');
  const open = async index => {
    const tab=await openPresentedEntry(page,cards.nth(index));
    await tab.locator('#message').waitFor();
    const url = new URL(tab.url());
    assert.equal(url.pathname,'/entries/reviewer/');
    assert.equal(url.searchParams.get('conversationId'),(await id(index)).split(':')[1]);
    return tab;
  };
  await send('请独立审阅：我们将尽快回复。');
  await cards.first().waitFor();
  await page.getByText('审阅意见：把答复时间写具体。',{exact:true}).first().waitFor();
  assert.match(results[0],/明天中午前答复/);
  assert.deepEqual(Object.keys(requests[0].find(item=>item.name==='ask_reviewer').parameters.properties),['text']);
  assert.ok(!requests[0].some(item=>item.name==='confirm_wording'));
  assert.equal(context.pages().length,1);
  const first = await open(0);
  await first.getByText('建议改为：我们将在明天中午前答复。',{exact:true}).first().waitFor();
  await first.close();
  for(const index of [1,2]) {
    await send('继续审阅第'+index+'稿');
    await cards.nth(index).waitFor();
    await page.getByText('审阅意见：把答复时间写具体。',{exact:true}).nth(index).waitFor();
  }
  assert.notEqual(await id(0),await id(1));assert.notEqual(await id(1),await id(2));assert.equal((await id(1)).split(':')[1],(await id(2)).split(':')[1]);
  await send('请在后台审阅这份文案');
  await page.locator('.prompt-primary:visible').waitFor();
  assert.equal(await cards.count(),3);
  await page.locator('.prompt-primary:visible').click();
  await page.getByText('审阅已提交，可在卡片中查看进度。',{exact:true}).first().waitFor();
  assert.match(results.at(-1),/accepted|queued/);
  await send('请独立审阅并确认定稿：周五上午开放报名。');
  await page.getByText('请打开审阅会话确认定稿。',{exact:true}).first().waitFor();
  assert.match(results.at(-1),/waiting_for_input/);
  assert.equal(await cards.last().locator('.resource-title').textContent(),'确认定稿：周五上午开放报名。');
  assert.equal(context.pages().length,1);
  const review = await open(4);
  await review.locator('.prompt-primary:visible').waitFor();
  if (screenshot) {await page.screenshot({path:screenshot+'.png'});await review.screenshot({path:screenshot+'.review.png'});}
  await review.locator('.prompt-primary:visible').click();
  await review.getByText('定稿已确认。',{exact:true}).first().waitFor();
  await review.close();
  await page.reload();await cards.nth(4).waitFor();
  const reopened = await open(4);
  await reopened.getByText('定稿已确认。',{exact:true}).first().waitFor();
  await page.setViewportSize({width:390,height:760});await page.locator('html').evaluate(el=>el.dataset.theme='dark');
  assert.ok(await cards.last().evaluate(el=>el.getBoundingClientRect().right <= innerWidth));
  if(screenshot)await page.screenshot({path:screenshot+'.mobile.png'});
  assert.deepEqual(errors,[]);
  console.log('PASS scoped tools, independent and continuing conversations, background receipt, separate approvals, card navigation, reload, narrow dark layout');
} catch(error) {
  console.error(errors,results);
  for(const tab of page?.context().pages() ?? []) console.error((await tab.locator('body').innerText({timeout:1000}).catch(()=>'' )).slice(-900));
  throw error;
} finally {
  await browser?.close();await app?.close();await model.close();
  await rm(home,{recursive:true,force:true,maxRetries:5,retryDelay:100});
}
