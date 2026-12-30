import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import inventory from '../config/capabilities.json' with { type: 'json' };
import { settingsFixture, settingsThemeCss } from './settings-ui-fixture.mjs';

const base = new URL('../extensions/studio-workstation/', import.meta.url);
const output = new URL('../.studio/settings-models-ui/', import.meta.url);
await mkdir(output, { recursive: true });
const [js, css, chinese, icons, font] = await Promise.all([
  readFile(new URL('dist/account-ui.js', base), 'utf8'), readFile(new URL('dist/account-ui.css', base), 'utf8'),
  readFile(new URL('l10n/bundle.l10n.zh-cn.json', base), 'utf8'),
  readFile(new URL('dist/codicons/codicon.css', base), 'utf8'), readFile(new URL('dist/codicons/codicon.ttf', base)),
]);
const iconCss = icons.replace(/url\([^)]+\)/g, `url(data:font/ttf;base64,${font.toString('base64')})`);
const browser = await chromium.launch({ channel: process.env.STEAMHARNESS_UI_BROWSER ?? 'chrome', headless: true });
const errors = [], checks = [];
try {
  for (const language of ['en', 'zh-cn']) for (const theme of ['light', 'dark', 'contrast']) for (const width of [1280, 640, 360]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } }); page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html></html>' }));
    const mount = async (platform = false) => {
      await page.goto('https://studio-settings.example.test');
      await page.setContent(`<!doctype html><html lang="${language}"><head><style>${settingsThemeCss(theme)}\n${iconCss}\n${css}</style></head><body data-platform="${platform}"><main id="account-app"></main><script id="studio-localization" type="application/json">${JSON.stringify({ locale: language, bundle: language === 'en' ? {} : JSON.parse(chinese) }).replaceAll('<', '\\u003c')}</script></body></html>`);
      await page.evaluate(() => { window.messages = []; window.acquireVsCodeApi = () => ({ postMessage: message => window.messages.push(message), setState: state => { window.savedState = state; } }); });
      await page.addScriptTag({ content: js });
    };
    await mount();
    const send = data => page.evaluate(data => window.dispatchEvent(new MessageEvent('message', { data })), data);
    const last = () => page.evaluate(() => window.messages.filter(message => message.type === 'settings-models').at(-1));
    const zh = language === 'zh-cn';
    const pane = page.locator('#settings-models'), dialog = page.getByRole('dialog');
    const refresh = pane.getByRole('button', { name: zh ? '刷新模型和价格' : 'Refresh models and prices', exact: true });
    const listTop = () => pane.locator('.settings-model-list').evaluate(list => list.offsetTop);
    const add = pane.getByRole('button', { name: zh ? '添加模型' : 'Add model', exact: true });
    const save = dialog.getByRole('button', { name: zh ? '保存' : 'Save', exact: true });
    const cancel = dialog.getByRole('button', { name: zh ? '取消' : 'Cancel', exact: true });
    const edit = row => row.getByRole('button', { name: zh ? '编辑' : 'Edit', exact: true });
    const choose = async (id, label) => {
      await page.locator(id).click();
      const menu = dialog.locator('.settings-dropdown-menu:popover-open');
      assert.equal(await menu.isVisible(), true, 'Dropdowns belong to the active modal and remain interactive');
      await menu.getByRole('option', { name: label, exact: true }).click();
    };
    const screenshot = async suffix => { if (theme !== 'contrast') await page.screenshot({ path: fileURLToPath(new URL(`${language}-${theme}-${width}-${suffix}.png`, output)) }); };
    await send({ type: 'settings', state: settingsFixture(language) });
    await send({ type: 'settings-models', state: { revision: 0, entries: [], systemAvailable: false } });
    await send({ type: 'settings-navigate', state: { section: 'models' } });
    assert.equal(await page.locator('#settings-title').textContent(), zh ? '模型' : 'Models');
    assert.equal(await pane.getByRole('table').count(), 0);
    const initialTop = await listTop();
    await add.click();
    assert.equal(await dialog.isVisible(), true);
    assert.equal(await page.locator('#user-model-source').isVisible(), false, 'OSS does not offer a system AI source');
    assert.equal(await page.locator('#user-model-name').evaluate(input => document.activeElement === input), true);
    for (const key of ['name', 'baseUrl', 'model']) {
      const field = dialog.locator(`#user-model-${key}`);
      const placeholderColor = () => field.evaluate(input => getComputedStyle(input, '::placeholder').color);
      await cancel.focus();
      await page.mouse.move(0, 0);
      const restingColor = await placeholderColor();
      await field.hover();
      assert.equal(await placeholderColor(), restingColor, `${key} placeholder color stays the same on hover`);
      await field.click();
      assert.equal(await placeholderColor(), restingColor, `${key} placeholder color stays the same on focus`);
    }
    await page.locator('#settings-search').evaluate(input => input.focus());
    assert.equal(await dialog.evaluate(element => element.contains(document.activeElement)), true, 'Background settings cannot receive focus');
    await cancel.focus(); await page.keyboard.press('Tab');
    assert.equal(await save.evaluate(button => document.activeElement === button), true);
    await page.locator('#user-model-apiKey').fill('discard-on-close');
    await page.keyboard.press('Escape');
    assert.equal(await dialog.count(), 0);
    assert.equal(await page.locator('#user-model-apiKey').inputValue(), '');
    assert.equal(await add.evaluate(button => document.activeElement === button), true);

    await add.click();
    await page.locator('#user-model-name').fill('My coding model');
    await choose('#user-model-apiKind', 'OpenAI Chat Completions');
    await page.locator('#user-model-baseUrl').fill('https://model.example.test/v1');
    await page.locator('#user-model-model').fill('MiniMax-M3');
    await screenshot('third-party-dialog');
    await page.locator('#user-model-apiKey').fill('ui-test-only-secret');
    await save.click();
    let saved = await last(); assert.equal(saved.model.source, 'third-party'); assert.equal(saved.model.apiKind, 'openai-completions');
    assert.equal(saved.model.apiKey, 'ui-test-only-secret'); assert.equal(await page.locator('#user-model-apiKey').inputValue(), '');
    assert.ok(!JSON.stringify(await page.evaluate(() => window.savedState)).includes('ui-test-only-secret'));
    assert.equal(await save.isDisabled(), true); assert.equal(await cancel.isDisabled(), true);
    assert.equal(await save.getAttribute('aria-busy'), 'true');
    assert.equal(await listTop(), initialTop, 'Saving does not add a status row behind the dialog');
    await page.keyboard.press('Escape'); assert.equal(await dialog.isVisible(), true, 'Saving cannot be dismissed accidentally');
    await send({ type: 'settings-models-result', requestId: saved.requestId, message: 'Model endpoint unavailable' });
    assert.equal(await dialog.getByRole('alert').textContent(), 'Model endpoint unavailable');
    assert.equal(await page.locator('#user-model-name').inputValue(), 'My coding model');
    await page.locator('#user-model-apiKey').fill('ui-test-only-secret'); await save.click(); saved = await last();
    const { apiKey: _, ...entry } = saved.model;
    let state = { revision: 1, entries: [{ ...entry, hasApiKey: true }], systemAvailable: false };
    await send({ type: 'settings-models-result', requestId: saved.requestId, state });
    assert.equal(await dialog.count(), 0); assert.equal(await pane.getByRole('table').count(), 1);
    assert.equal(await listTop(), initialTop, 'Saved does not push the list down');
    assert.deepEqual(await pane.getByRole('columnheader').allTextContents(), zh
      ? ['模型', '能力', '服务商', '上下文窗口', '最大输出', '操作']
      : ['Model', 'Capabilities', 'Provider', 'Context window', 'Max output', 'Actions']);
    const firstRow = pane.locator(`[data-model-id="${entry.id}"]`);
    assert.ok((await firstRow.innerText()).includes(zh ? '默认模型' : 'Default model'));
    assert.equal(await firstRow.locator('.model-brand-minimax').count(), 1, 'API compatibility must not misidentify the model brand');
    const customRowHeight = (await firstRow.boundingBox()).height;
    assert.ok(customRowHeight <= 50, 'A custom model name and ID fit in a compact row');
    state = { ...state, systemAvailable: true };
    await send({ type: 'settings-models', state: { ...state, catalogLoading: true } });
    assert.equal(await refresh.getAttribute('aria-busy'), 'true');
    assert.equal(await refresh.isDisabled(), true);
    assert.doesNotMatch(await pane.innerText(), /Loading|加载中|No system AI|暂无可用的系统 AI/);
    assert.equal(await firstRow.isVisible(), true, 'Custom models remain usable while built-in models load');
    await send({ type: 'settings-models', state });
    assert.equal(await refresh.getAttribute('aria-busy'), 'false');
    assert.ok((await pane.innerText()).includes(zh ? '暂无可用的系统 AI 模型，请检查当前登录账户和 AI 套餐。' : 'No system AI models available. Check your signed-in account and AI subscription.'), 'The missing built-in catalogue explains the shared account state');
    const plans = pane.locator('[data-model-group="system"] .settings-model-plans');
    const aiPage = 'https://studio-settings.example.test/settings/ai';
    await send({ type: 'settings-models', state: { ...state, plans: { loading: true, failed: false } } });
    assert.equal(await plans.getAttribute('aria-busy'), 'true');
    assert.equal(await plans.locator('h3 .codicon-loading').isVisible(), true);
    assert.doesNotMatch(await plans.innerText(), /Loading|加载中|No AI plans|暂无在售/);
    await send({ type: 'settings-models', state: { ...state, plans: { loading: false, failed: true } } });
    assert.equal(await plans.getByRole('status').textContent(), zh ? '暂时无法加载 AI 套餐。' : 'Unable to load AI plans.');
    const retryPlans = plans.getByRole('button', { name: zh ? '重试' : 'Retry', exact: true });
    await retryPlans.click();
    assert.equal(await page.evaluate(() => window.messages.at(-1)?.type), 'retry-model-plans');
    await send({ type: 'settings-models', state: { ...state, plans: { loading: false, failed: false, catalog: { url: `${aiPage}#ai-group-subscriptions`, offers: [] } } } });
    assert.equal(await plans.getByRole('status').textContent(), zh ? '暂无在售的 AI 套餐。' : 'No AI plans are currently available.');
    const planCatalogue = { url: `${aiPage}#ai-group-subscriptions`, offers: [1, 2, 3].map(id => ({
      name: zh ? `示例套餐 ${id}` : `Example plan ${id}`, url: `${aiPage}#ai-subscription-${id}`,
      description: zh ? '示例套餐说明' : 'Example plan description', price: zh ? `¥${id * 20}.00 / 30 天` : `CN¥${id * 20}.00 / 30 days`,
    })) };
    const withPlans = { ...state, plans: { loading: false, failed: false, catalog: planCatalogue } };
    await send({ type: 'settings-models', state: withPlans });
    assert.equal(await plans.getByRole('heading', { name: zh ? '在售 AI 套餐' : 'Available AI plans' }).count(), 1);
    assert.equal(await plans.getByRole('listitem').count(), 3);
    await send({ type: 'settings-models', state: { ...withPlans, plans: { ...withPlans.plans, failed: true } } });
    assert.equal(await plans.getByRole('status').textContent(), zh ? '暂时无法刷新 AI 套餐，显示上次加载的结果。' : 'Unable to refresh AI plans. Showing previous results.');
    assert.equal(await plans.getByRole('listitem').count(), 3);
    await retryPlans.click();
    await send({ type: 'settings-models', state: { ...withPlans, plans: { ...withPlans.plans, failed: true, loading: true } } });
    assert.equal(await retryPlans.isDisabled(), true);
    assert.equal(await plans.getByRole('listitem').count(), 3);
    await send({ type: 'settings-models', state: withPlans });
    assert.equal(await retryPlans.count(), 0);
    assert.deepEqual(await plans.getByRole('link').evaluateAll(links => links.map(link => link.href)), [planCatalogue.url, ...planCatalogue.offers.map(offer => offer.url)]);
    assert.equal(await plans.evaluate(section => {
      const viewport = section.closest('.settings-model-table-viewport').getBoundingClientRect();
      const bounds = section.getBoundingClientRect();
      return bounds.left >= viewport.left && bounds.right <= viewport.right && section.scrollWidth <= section.clientWidth;
    }), true, 'All plan details fit without the table’s horizontal scroll');
    const plan = plans.getByRole('link', { name: planCatalogue.offers[0].name });
    await plan.focus(); await send({ type: 'settings-models', state: withPlans });
    assert.equal(await plan.evaluate(link => link === document.activeElement), true, 'A catalogue update preserves keyboard focus on the selected link');
    if (theme === 'dark' && width === 640) await screenshot('plan-offers');
    if (theme === 'dark' && width === 360) {
      await page.context().route(aiPage, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><h1>Plan details</h1>' }));
      const [popup] = await Promise.all([page.waitForEvent('popup'), plan.press('Enter')]);
      await popup.waitForURL(planCatalogue.offers[0].url);
      assert.equal(await popup.getByRole('heading', { name: 'Plan details' }).count(), 1);
      await popup.close();
    }
    state = { ...state, systemAvailable: false };
    await send({ type: 'settings-models', state: { ...state, plans: withPlans.plans } });
    assert.equal(await plans.count(), 0, 'Offline settings never show stale account offers');
    await edit(firstRow).click(); assert.equal(await page.locator('#user-model-apiKey').inputValue(), '');
    await send({ type: 'settings-models', state }); // Replacing rows must not break the dialog's return focus.
    await cancel.click(); assert.equal(await edit(firstRow).evaluate(button => document.activeElement === button), true);

    const brandModels = ['openai/gpt-6.1-sol', 'anthropic.claude-sonnet-4-5', 'gemini-2.5-pro', 'deepseek-chat', 'qwen3-coder', 'kimi-k2', 'MiniMax-M3', 'doubao-seed-1-6', 'grok-4', 'mistral-large', 'meta-llama/Llama-4', 'glm-4.5'];
    const builtins = brandModels.map((model, index) => ({ id: `system-${index}`, source: 'system', credentialId: 'plan-one', model, name: `Built-in Model ${index}` }));
    state = {
      ...state, systemAvailable: true, entries: [...state.entries, ...builtins],
      providerNames: Object.fromEntries(builtins.map(model => [model.id, 'My AI account'])),
      modelDetails: { 'system-0': { capabilities: { vision: true, webSearch: true, reasoning: true, toolCalling: true }, contextWindow: 1_048_576, maxTokens: 32_768 } },
    };
    await send({ type: 'settings-models', state: { ...state, plans: withPlans.plans } });
    assert.equal(await plans.count(), 0, 'Available built-in models replace the offers');
    // Configured models are informational, distinct from the models the account may use.
    const prices = { input: 0.75, output: 2.5, cacheRead: 0.025, cacheWrite: 0.625, multiplier: 0.25 };
    const offer = { ...planCatalogue.offers[0], kind: 'subscription', daily: 2, monthly: 40, days: 30, price: '¥39.00' };
    const pricedState = {
      ...state, entries: [builtins[0], entry], configuredModels: [
        { id: builtins[0].model, name: builtins[0].name, available: true, price: prices, source: 'Active plan' },
        { id: 'listed', name: 'Listed only', available: false, price: prices, plansUrl: 'https://store.test/?resource=ai-plan&model=listed' },
      ], plans: { loading: false, failed: false, catalog: { url: planCatalogue.url, offers: [offer] } },
    };
    await send({ type: 'settings-models', state: pricedState });
    const listed = pane.locator('.settings-priced-model');
    assert.equal(await listed.count(), 2);
    assert.equal(await listed.last().locator('button:visible').count(), 0);
    assert.equal(await listed.first().locator('.settings-priced-status').textContent(), zh ? '扣费来源：Active plan' : 'Billed to: Active plan');
    assert.equal(await listed.last().getByRole('link', { name: /Listed only/ }).getAttribute('href'), pricedState.configuredModels[1].plansUrl);
    assert.deepEqual(await listed.last().locator('dd').allTextContents(), ['$0.75', '$2.5', '$0.025', '$0.625']);
    assert.equal(await pane.locator('.settings-model-plans li').count(), 1);
    assert.deepEqual(await pane.locator('.settings-plan-limits dd').allTextContents(), ['$2', zh ? '未单独设限' : 'No extra cap', '$40']);
    const checkLayout = () => page.evaluate(() => {
      const main = document.querySelector('#settings-main');
      const card = document.querySelector('.settings-priced-model');
      const link = document.querySelector('.settings-model-plans li a');
      return [main.scrollTop, main.scrollHeight, card.getBoundingClientRect().top, link.getBoundingClientRect().top];
    });
    assert.equal(await pane.locator('.settings-model-custom-list').evaluate(view => view.scrollWidth <= view.clientWidth), true,
      'Custom models use the same available width as the price comparison');
    const disclosure = listed.first().locator('.settings-priced-details summary');
    await disclosure.focus();
    await disclosure.press('Enter');
    assert.equal(await listed.first().locator('code').innerText(), builtins[0].model);
    assert.ok(await listed.first().locator('.settings-priced-meta').isVisible(), 'Keyboard users can inspect the model ID, capabilities and multiplier');
    const firstOffer = pane.locator('.settings-model-plans li a').first();
    await firstOffer.focus();
    await page.locator('#settings-main').evaluate(main => { main.scrollTop = 64; });
    const linkNode = await firstOffer.elementHandle();
    const cardNode = await listed.first().elementHandle();
    const beforeFocus = await checkLayout();
    for (const incoming of [
      { ...pricedState, catalogLoading: true },
      { ...pricedState, plans: { ...pricedState.plans, loading: true } },
      pricedState,
    ]) {
      await send({ type: 'settings-models', state: incoming });
      assert.deepEqual(await checkLayout(), beforeFocus, 'Checking prices must not insert a loading row or shift the page');
      assert.ok(await linkNode.evaluate(el => el.isConnected && el === document.activeElement), 'Keep the same focused plan link');
      assert.ok(await cardNode.evaluate(el => el.isConnected), 'An unchanged price card must stay mounted');
    }
    const refreshRates = pane.getByRole('button', { name: zh ? '刷新模型和价格' : 'Refresh models and prices' });
    await refreshRates.evaluate(button => button.click());
    const checkRequest = await last();
    assert.equal(checkRequest.action, 'catalog');
    assert.equal(await refreshRates.getAttribute('aria-busy'), 'true');
    assert.deepEqual(await checkLayout(), beforeFocus, 'Manual refresh also leaves the list in place');
    await send({ type: 'settings-model-catalog', requestId: checkRequest.requestId, state: pricedState });
    assert.equal(await refreshRates.isEnabled(), true);
    assert.ok(await linkNode.evaluate(el => el === document.activeElement));
    const updated = { ...pricedState, configuredModels: pricedState.configuredModels.map(model =>
      ({ ...model, price: { ...model.price, input: 1.25 } })) };
    await send({ type: 'settings-models', state: updated });
    assert.equal(await listed.first().locator('dd').first().textContent(), '$1.25');
    assert.ok(await listed.first().locator('.settings-priced-meta').isVisible(), 'Price updates preserve expanded specifications');
    assert.deepEqual(await checkLayout(), beforeFocus);
    assert.ok(await firstOffer.evaluate(el => el === document.activeElement));
    await page.locator('#settings-main').evaluate(main => { main.scrollTop = 0; });
    const bounds = await pane.locator('.settings-priced-models,.settings-model-plans').evaluateAll(items =>
      items.every(item => item.scrollWidth <= item.clientWidth && item.getBoundingClientRect().right <= innerWidth));
    assert.ok(bounds, 'Prices and plan offers fit without horizontal scrolling');
    await pane.getByRole('button', { name: zh ? '余额与套餐' : 'Balance and plans' }).click();
    assert.equal(await page.evaluate(() => window.messages.at(-1)?.type), 'settings-models-account');
    if (theme !== 'contrast' && (width === 1280 || width === 360)) {
      const model = builtins[0].model;
      const owned = [{ id: 'month', name: 'Monthly', expiresAt: null }, { id: 'pack', name: 'Pack', expiresAt: null }];
      const prefs = { model, balance: false, balanceAvailable: true, isDefault: false, plans: owned, order: [], defaultOrder: ['month', 'pack'] };
      const readOnly = { ...prefs, model: 'listed', plans: [], defaultOrder: [] };
      const billing = { scope: 'demo-account', snapshot: {
        balance: 26.75, balanceCreditCnyCents: 100, canRecharge: true, editable: true, preferences: [prefs, readOnly],
      } };
      const publishBilling = state => send({ type: 'settings-model-billing', state });
      const lastBilling = () => page.evaluate(() => window.messages.filter(message =>
        ['settings-model-billing-action', 'settings-model-billing-update'].includes(message.type)).at(-1));
      const saveBilling = (requestId, error) => send({ type: 'settings-model-billing-result', requestId, error });
      const topUp = pane.getByRole('button', { name: zh ? '充值' : 'Top up', exact: true });
      const browse = pane.getByRole('button', { name: zh ? '选购套餐' : 'Browse plans', exact: true });
      await publishBilling({ ...billing, snapshot: { ...billing.snapshot, canRecharge: false } });
      assert.ok(await topUp.isVisible() && await topUp.isDisabled());
      assert.equal(await pane.locator('#settings-recharge-note').innerText(), zh ? '当前服务暂未开放充值。' : 'Top-ups are unavailable on this server.');
      await browse.click();
      assert.deepEqual(await lastBilling(), { type: 'settings-model-billing-action', action: 'plans', scope: billing.scope });
      assert.ok(await pane.locator('.settings-model-billing').evaluate(n => n.scrollWidth <= n.clientWidth));
      await screenshot('topup-disabled');
      await publishBilling({ ...billing, snapshot: { ...billing.snapshot, balance: 29.8559221 } });
      assert.equal(await pane.locator('.settings-billing-amount').textContent(), '$29.86');
      await publishBilling(billing);
      assert.equal(await pane.locator('.settings-billing-amount').textContent(), '$26.75');
      assert.equal(await pane.locator('.settings-billing-model').textContent(), builtins[0].name);
      assert.equal(await pane.locator('.settings-priced-model.is-default').count(), 1);
      if (width === 1280) {
        const offsets = await pane.locator('.settings-priced-model').evaluateAll(rows =>
          rows.map(row => [...row.querySelectorAll('.settings-model-rates dd')].map(dd => dd.getBoundingClientRect().left)));
        assert.deepEqual(offsets[0], offsets[1], 'Compare the same rate in the same column');
        assert.deepEqual(await pane.locator('.settings-rate-labels span').evaluateAll(labels =>
          labels.map(label => label.getBoundingClientRect().left)), offsets[0], 'Rate labels line up with each price');
        assert.ok(await pane.locator('.settings-priced-labels').evaluate(header =>
          [...header.querySelectorAll('span')].every(label => label.offsetHeight <= 22)), 'Use a single row of column labels');
      }
      assert.equal(await pane.locator('#settings-recharge-note').isVisible(), false);
      await topUp.click();
      assert.equal((await lastBilling()).action, 'recharge');
      const toggle = listed.last().getByRole('switch');
      await toggle.focus();
      const before = await toggle.elementHandle();
      await toggle.press('Space');
      const enable = await lastBilling();
      assert.deepEqual(enable.change, { balance: true });
      assert.equal(enable.model, 'listed', 'An account can enable balance before the model is callable');
      assert.equal(await toggle.getAttribute('aria-checked'), 'false', 'Only a confirmed state changes the switch');
      assert.equal(await toggle.getAttribute('aria-busy'), 'true');
      await toggle.press('Space');
      assert.equal((await lastBilling()).requestId, enable.requestId, 'Pending switches deduplicate activation');
      const enabled = { ...billing, snapshot: { ...billing.snapshot, preferences: [prefs, { ...readOnly, balance: true }] } };
      await publishBilling(enabled);
      await saveBilling(enable.requestId);
      assert.equal(await toggle.getAttribute('aria-checked'), 'true');
      assert.ok(await before.evaluate(node => node.isConnected && node === document.activeElement));
      const layout = await checkLayout();
      await publishBilling({ ...enabled, loading: true });
      await publishBilling(enabled);
      assert.deepEqual(await checkLayout(), layout);
      assert.ok(await before.evaluate(node => node === document.activeElement));
      await toggle.press('Space');
      const disable = await lastBilling();
      assert.deepEqual(disable.change, { balance: false });
      await saveBilling(disable.requestId, 'Fixture save failed');
      assert.equal(await toggle.getAttribute('aria-checked'), 'true');
      assert.match(await pane.locator('.settings-billing-status').textContent(), /Fixture save failed/);
      await toggle.press('Space');
      const retry = await lastBilling();
      await publishBilling(billing);
      await saveBilling(retry.requestId);
      assert.equal(await toggle.getAttribute('aria-checked'), 'false');
      const settings = listed.first().getByRole('button', { name: zh ? 'Built-in Model 0 扣费设置' : 'Billing settings for Built-in Model 0' });
      await settings.click();
      const editor = page.locator('.settings-billing-dialog');
      const accountDefault = editor.getByRole('checkbox');
      await accountDefault.check();
      assert.equal((await accountDefault.boundingBox()).width, 16);
      assert.equal(await editor.locator('.settings-billing-fields').evaluate(fields =>
        getComputedStyle(fields).gridTemplateColumns.split(' ').length), 1);
      await editor.getByRole('button', { name: zh ? '上移 Pack' : 'Move Pack up' }).click();
      assert.deepEqual(await editor.locator('li strong').allTextContents(), ['Pack', 'Monthly']);
      await editor.getByRole('button', { name: zh ? '恢复默认顺序' : 'Restore default order' }).click();
      assert.deepEqual(await editor.locator('li strong').allTextContents(), ['Monthly', 'Pack']);
      await editor.getByRole('button', { name: zh ? '上移 Pack' : 'Move Pack up' }).click();
      await editor.getByRole('button', { name: zh ? '保存' : 'Save', exact: true }).click();
      const save = await lastBilling();
      assert.deepEqual(save.change, { isDefault: true, order: ['pack', 'month'] });
      await saveBilling(save.requestId);
      assert.equal(await editor.isVisible(), false);
      assert.ok(await settings.evaluate(button => button === document.activeElement));
      await screenshot('balance-controls');
      await settings.click();
      await publishBilling({ scope: 'next-account', loading: true });
      assert.equal(await editor.isVisible(), false, 'Account changes close a stale billing form');
      assert.equal(await listed.first().locator('.settings-priced-meta').isVisible(), false, 'Expanded rows belong to the previous account');
      assert.equal(await pane.locator('.settings-billing-amount').textContent(), '—');
      await publishBilling({});
    }
    await send({ type: 'settings-models', state: { ...pricedState, entries: [entry], configuredModels: [pricedState.configuredModels[1]] } });
    assert.equal(await listed.count(), 1, 'A signed-in account without a plan still sees the configured models');
    assert.equal(await listed.getByText(zh ? '暂无可用额度' : 'No available quota').count(), 1);
    const precise = { input: 0.0000000001, output: 5367.5356808067, cacheRead: 0, cacheWrite: 1, multiplier: 0.0001 };
    await send({ type: 'settings-models', state: {
      ...pricedState,
      configuredModels: [{ ...pricedState.configuredModels[0], price: precise }, pricedState.configuredModels[1]],
      plans: { ...pricedState.plans, catalog: { url: planCatalogue.url, offers: [{ ...offer, daily: 35841.99 }] } },
    } });
    assert.equal(await listed.first().locator('dd').first().textContent(), '$0.0000000001');
    assert.ok(await listed.first().locator('dt').first().isVisible());
    assert.ok(await pane.locator('.settings-model-rates dd, .settings-plan-limits dd').evaluateAll(items =>
      items.filter(el => el.textContent.startsWith('$')).every(el => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return range.getClientRects().length === 1 && el.scrollWidth <= el.clientWidth + 1;
      })), 'A long quote or allowance must never split a number across lines');
    assert.ok(await pane.locator('.settings-priced-models,.settings-model-plans').evaluateAll(items =>
      items.every(item => item.scrollWidth <= item.clientWidth)), 'High-precision prices fit the settings panel');
    await screenshot('precise-quotes');
    const credit = { ...offer, kind: 'pack', quotaUsd: 9.75, days: 1, icon: 'bot' };
    await send({ type: 'settings-models', state: { ...pricedState, entries: [], plans: { ...pricedState.plans,
      catalog: { url: planCatalogue.url, offers: [credit] } } } });
    assert.equal(await pane.locator('table').count(), 0, 'A custom-model placeholder has no empty column headers');
    assert.equal(await pane.locator('.settings-custom-empty').isVisible(), true);
    assert.equal(await pane.locator('.settings-plan-icon svg').count(), 1);
    assert.deepEqual(await pane.locator('.settings-plan-limits dd').allTextContents(), ['$9.75', zh ? '1 天' : '1 day']);
    assert.equal(await listed.first().locator('.settings-priced-status').textContent(), zh ? '暂不可用' : 'Temporarily unavailable');
    assert.equal(await listed.locator('[data-model-id],button:visible').count(), 0, 'A listing cannot be selected without an executable reference');
    if (width === 1280 && theme === 'light') {
      const displayIcons = icons => send({ type: 'settings-models', state: { ...pricedState,
        plans: { ...pricedState.plans, catalog: { url: planCatalogue.url, offers: icons.map(icon => ({ ...credit, icon })) } },
      } });
      await displayIcons(['sparkles', 'bot', 'brain', 'cpu', 'zap', 'code', 'rocket', 'gem']);
      const shapes = await pane.locator('.settings-plan-icon svg').evaluateAll(nodes => nodes.map(svg => svg.innerHTML));
      assert.equal(new Set(shapes).size, 8, 'Each plan preset uses its own local Lucide glyph');
      const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgiN/xHwADkQIXvrwHbwAAAABJRU5ErkJggg==';
      await displayIcons([png, 'https://outside.invalid/icon.png', 'data:image/png;base64,YWJj']);
      const artwork = pane.locator('.settings-plan-icon');
      await artwork.nth(2).locator('svg').waitFor();
      assert.equal(await artwork.locator('img').count(), 1);
      await artwork.first().locator('img').evaluate(image => image.decode());
      assert.equal(await artwork.nth(1).locator('svg').count(), 1, 'An external image URL is never loaded');
    }
    await page.locator('#settings-search').fill('Listed only');
    assert.ok(await pane.isVisible());
    await page.locator('#settings-search').fill('');
    await send({ type: 'settings-models', state });
    const systemGroup = pane.locator('[data-model-group="system"]'), customGroup = pane.locator('[data-model-group="third-party"]');
    assert.deepEqual(await pane.locator('tbody').evaluateAll(groups => groups.map(group => group.dataset.modelGroup)), ['system', 'third-party']);
    assert.equal(await systemGroup.locator('[data-model-id]').count(), 12, 'All available built-in models appear without adding them');
    assert.equal(await systemGroup.getByRole('button', { name: zh ? '编辑' : 'Edit', exact: true }).count(), 0);
    assert.equal(await systemGroup.getByRole('button', { name: zh ? '删除' : 'Delete', exact: true }).count(), 0);
    assert.equal(await customGroup.locator('[data-model-id]').count(), 1);
    assert.equal(await systemGroup.locator('.model-brand').count(), brandModels.length, 'Common model families have brand icons');
    assert.equal(await systemGroup.locator('.model-brand').evaluateAll(icons => icons.every(icon => getComputedStyle(icon).maskImage.includes('data:image/svg+xml'))), true, 'Icons work offline from the bundled stylesheet');
    const systemRow = systemGroup.locator('[data-model-id="system-0"]');
    assert.equal(await systemRow.getByText('My AI account', { exact: true }).count(), 1);
    const modelName = await systemRow.locator('.settings-model-name strong').boundingBox();
    const modelId = systemRow.getByRole('rowheader').locator('.settings-model-id');
    assert.equal(await modelId.textContent(), builtins[0].model);
    assert.ok((await modelId.boundingBox()).y >= modelName.y + modelName.height, 'The ID sits below the name');
    const capabilities = systemRow.getByRole('cell').first();
    assert.deepEqual(await capabilities.locator('.settings-model-capability').allTextContents(),
      zh ? ['视觉', '联网搜索', '推理', '工具调用'] : ['Vision', 'Web search', 'Model reasoning', 'Tool calling']);
    assert.equal(await systemRow.getByRole('rowheader').locator('.settings-model-capability').count(), 0);
    assert.equal(await systemRow.getByRole('cell', { name: '1,048,576', exact: true }).count(), 1);
    assert.equal(await systemRow.getByRole('cell', { name: '32,768', exact: true }).count(), 1);
    assert.equal(await capabilities.locator('.settings-model-capabilities').evaluate(details => details.scrollWidth <= details.clientWidth), true, 'Labels wrap within the capabilities column');
    const columnWidths = await pane.getByRole('columnheader').evaluateAll(cells => cells.map(cell => cell.getBoundingClientRect().width));
    assert.ok(Math.max(...columnWidths) <= 2.1 * Math.min(...columnWidths), 'Column widths stay balanced');
    assert.ok(Math.abs(columnWidths[3] - columnWidths[4]) < 1, 'The token columns share the remaining space equally');
    const hoverRow = systemGroup.locator('[data-model-id="system-1"]');
    const emptyCells = await hoverRow.getByRole('cell').allTextContents();
    assert.equal(emptyCells[0], '—');
    assert.deepEqual(emptyCells.slice(2, 4), Array(2).fill(zh ? '未提供' : 'Not provided'));
    assert.equal(await hoverRow.locator('.settings-model-capability').count(), 0);
    await page.evaluate(() => document.documentElement.style.setProperty('--vscode-list-hoverBackground', 'rgba(127, 127, 127, .15)'));
    await hoverRow.hover();
    const hoverBackgrounds = await hoverRow.locator(':scope > *').evaluateAll(cells => cells.map(cell => {
      const style = getComputedStyle(cell); return [style.backgroundColor, style.backgroundImage];
    }));
    assert.ok(hoverBackgrounds[0][1].includes('0.15'), 'Translucent theme hover is applied');
    assert.ok(hoverBackgrounds.every(value => JSON.stringify(value) === JSON.stringify(hoverBackgrounds[0])), 'Sticky actions and the rest of the row use the same background without stacked hover layers');
    await screenshot('compact-hover');
    await page.evaluate(() => document.documentElement.style.removeProperty('--vscode-list-hoverBackground'));
    const groupToggle = systemGroup.locator('.settings-model-group button');
    await groupToggle.press('Enter'); assert.equal(await systemGroup.locator('[data-model-id]').count(), 0);
    assert.equal(await groupToggle.evaluate(button => document.activeElement === button), true);
    await page.locator('#settings-search').fill('Built-in Model 3');
    assert.equal(await pane.isVisible(), true, 'Search also finds models in collapsed groups');
    await page.locator('#settings-search').fill('');
    await groupToggle.focus();
    await send({ type: 'settings-models', state });
    assert.equal(await groupToggle.evaluate(button => document.activeElement === button), true, 'Host updates preserve the focused group toggle');
    await groupToggle.press('Enter'); assert.equal(await systemGroup.locator('[data-model-id]').count(), 12);
    await refresh.click(); const request = await last(); assert.equal(request.action, 'catalog');
    assert.equal(await refresh.isDisabled(), true);
    await send({ type: 'settings-models', state: { ...state, catalogLoading: true } });
    assert.equal(await systemGroup.locator('[data-model-id]').count(), 12, 'Refreshing retains the existing catalogue');
    await send({ type: 'settings-model-catalog', requestId: 'obsolete', catalog: { entries: [] } });
    assert.equal(await refresh.isDisabled(), true, 'An obsolete reply cannot finish the active refresh');
    await send({ type: 'settings-model-catalog', requestId: request.requestId, message: 'Catalogue offline', state: { ...state, catalogLoading: false, catalogError: 'Catalogue offline' } });
    assert.equal(await systemGroup.locator('[data-model-id]').count(), 12);
    assert.equal(await systemRow.getByRole('cell', { name: '32,768', exact: true }).count(), 1);
    assert.ok((await pane.innerText()).includes('Catalogue offline'));
    await refresh.click(); const retry = await last(); assert.notEqual(retry.requestId, request.requestId);
    builtins[0] = { ...builtins[0], name: 'Updated built-in model' };
    state = { ...state, entries: [state.entries[0], ...builtins], modelDetails: { 'system-0': { maxTokens: 65_536 } } };
    await send({ type: 'settings-models', state });
    await send({ type: 'settings-model-catalog', requestId: retry.requestId, catalog: { entries: [] } });
    assert.equal(await refresh.isDisabled(), false);
    assert.ok(!(await pane.innerText()).includes('Catalogue offline'));
    assert.ok((await systemRow.innerText()).includes('Updated built-in model'));
    assert.equal(await systemRow.getByRole('cell', { name: '65,536', exact: true }).count(), 1);
    const makeDefault = systemRow.getByRole('button', { name: zh ? '设为默认' : 'Set as default', exact: true });
    const beforePreference = await listTop();
    await makeDefault.click();
    assert.equal(await makeDefault.getAttribute('aria-busy'), 'true');
    assert.equal(await listTop(), beforePreference);
    const preference = await last(); assert.equal(preference.action, 'default'); assert.equal(preference.id, 'system-0');
    state = { ...state, revision: 2, entries: [builtins[0], state.entries[0], ...builtins.slice(1)] };
    await send({ type: 'settings-models-result', requestId: preference.requestId, state });
    assert.equal(await listTop(), beforePreference);
    assert.ok((await systemRow.innerText()).includes(zh ? '默认模型' : 'Default model'));
    await page.locator('#settings-search').fill('Updated built-in model'); assert.equal(await pane.isVisible(), true);
    await page.locator('#settings-search').fill('');
    const long = { ...state.entries[1], id: 'long-model', name: 'A long model name for documentation, coding and project planning', model: 'provider/long-model-identifier-for-project-planning', baseUrl: 'https://long-provider-endpoint.example.test/compatible/api/v1' };
    state = { ...state, entries: [...state.entries, long] }; await send({ type: 'settings-models', state });
    assert.equal((await pane.locator('[data-model-id="long-model"]').boundingBox()).height, customRowHeight, 'Long custom names, IDs and endpoints stay in the two-line row');
    assert.equal(await pane.locator('[data-model-id="long-model"] .settings-model-identity > .codicon-plug').count(), 1, 'Unknown model identifiers retain a neutral fallback');
    await screenshot('table');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'Only the table scrolls horizontally');
    const viewport = pane.getByRole('region', { name: zh ? '我的模型' : 'Your models' });
    assert.equal(await viewport.evaluate(element => element.getBoundingClientRect().right <= innerWidth), true);
    if (width === 360) assert.equal(await viewport.evaluate(element => element.scrollWidth > element.clientWidth), true);
    await viewport.evaluate(element => { element.scrollLeft = element.scrollWidth; });
    const remove = pane.locator('[data-model-id="long-model"]').getByRole('button', { name: zh ? '删除' : 'Delete', exact: true });
    const beforeDelete = (await last()).requestId; await remove.click(); assert.equal((await last()).requestId, beforeDelete);
    const armedRow = pane.locator('[data-model-id="long-model"]');
    const confirm = armedRow.getByRole('button', { name: zh ? '确认删除' : 'Confirm delete', exact: true });
    const confirmBox = await confirm.boundingBox();
    assert.ok(confirmBox.height <= 30, 'The armed delete label stays on one line instead of stacking in the actions column');
    assert.equal((await armedRow.boundingBox()).height, customRowHeight, 'The armed delete label does not grow the row');
    await confirm.click();
    const deleted = await last(); assert.equal(deleted.action, 'delete');
    state = { ...state, revision: 5, entries: state.entries.filter(model => model.id !== long.id) };
    await send({ type: 'settings-models-result', requestId: deleted.requestId, state });

    await page.setViewportSize({ width, height: 360 });
    await add.click();
    await page.locator('#user-model-apiKey').fill('short-window-secret');
    assert.equal(await dialog.locator('.settings-model-fields').evaluate(element => element.scrollHeight > element.clientHeight), true);
    const footer = await dialog.locator('footer').boundingBox(), box = await dialog.boundingBox();
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= 360);
    assert.ok(footer.y + footer.height <= 360 && footer.y >= box.y, 'Actions remain visible when the fields scroll');
    await screenshot('short-dialog');
    const protocol = page.locator('#user-model-apiKind');
    await protocol.scrollIntoViewIfNeeded();
    await protocol.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await protocol.press('Enter');
    await dialog.locator('.settings-dropdown-menu:popover-open').waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await dialog.isVisible(), true, 'Escape closes the dropdown before the dialog');
    assert.equal(await dialog.locator('.settings-dropdown-menu:popover-open').count(), 0);
    await page.keyboard.press('Escape'); assert.equal(await dialog.count(), 0);
    assert.equal(await page.locator('#user-model-apiKey').inputValue(), '');
    await page.setViewportSize({ width, height: 900 });
    await send({ type: 'settings-models', state: { ...state, canImportAttributes: true } });
    await edit(pane.locator(`[data-model-id="${entry.id}"]`)).click();
    const importSettings = dialog.getByRole('button', { name: zh ? '获取系统 AI 配置' : 'Import System AI settings' });
    await importSettings.click();
    assert.equal(await importSettings.getAttribute('aria-busy'), 'true');
    assert.doesNotMatch(await dialog.innerText(), /Loading|加载中/);
    const importAttempt = await last();
    assert.equal(importAttempt.action, 'import-attributes');
    assert.equal(importAttempt.modelId, 'MiniMax-M3');
    assert.equal(await save.isDisabled(), true);
    await send({ type: 'settings-model-attributes', requestId: importAttempt.requestId, message: 'System AI catalogue unavailable' });
    assert.equal(await dialog.getByRole('alert').textContent(), 'System AI catalogue unavailable');
    await importSettings.click();
    const importRetry = await last();
    await send({ type: 'settings-model-attributes', requestId: importRetry.requestId, attributes: {
      name: 'MiniMax M3', vision: true, toolCalling: false, input: ['text', 'image'], contextWindow: 100000, maxTokens: 16000,
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, thinkingLevelMap: { high: 'high', max: null, persistent: null },
    } });
    assert.equal(await page.locator('#user-model-name').inputValue(), 'MiniMax M3');
    assert.equal(await page.locator('#user-model-baseUrl').inputValue(), entry.baseUrl);
    assert.equal(await page.locator('#user-model-attribute-maxTokens').inputValue(), '16000');
    const persistent = page.locator('#user-model-attribute-thinking-persistent');
    assert.equal(await persistent.inputValue(), 'unsupported');
    assert.deepEqual(await persistent.locator('option').evaluateAll(options => options.map(option => option.value)),
      ['', ...inventory.botReasoning.persistentProtocols, 'unsupported']);
    assert.equal(await persistent.locator('option[value="codex"]').textContent(), zh ? 'Codex 兼容' : 'Codex compatible');
    await persistent.selectOption('codex');
    assert.ok((await dialog.innerText()).includes(zh ? '持续推理（24 小时）' : 'Persistent reasoning (24 h)'));
    await page.locator('#user-model-attribute-maxTokens').fill('8192');
    await screenshot('imported-attributes');
    await save.click();
    const customized = await last();
    assert.equal(customized.attributes.maxTokens, 8192);
    assert.equal(customized.attributes.toolCalling, false);
    assert.deepEqual(customized.attributes.thinkingLevelMap, { high: 'high', max: null, persistent: 'codex' });
    assert.equal(customized.model.apiKey, '');
    await send({ type: 'settings-models-result', requestId: customized.requestId, state });
    await add.click(); await send({ type: 'settings-navigate', state: { section: 'general' } });
    assert.equal(await dialog.count(), 0, 'Host navigation never leaves an orphaned modal');

    await mount(true);
    await send({ type: 'settings', state: settingsFixture(language) });
    await send({ type: 'settings-models', state: { revision: 0, entries: [], systemAvailable: false } });
    await send({ type: 'account', state: { status: 'authenticated', serverUrl: new URL(aiPage).origin,
      user: { userId: 'new-user', displayName: 'New user', email: 'new@example.test' } } });
    await send({ type: 'settings-navigate', state: { section: 'models' } });
    const banner = { scope: 'welcome-scope', revision: 2, busy: false,
      title: zh ? '新人套餐 · DeepSeek Flash 专享 $10 额度' : 'Welcome pack · $10 for DeepSeek Flash',
      description: zh ? '领取后 30 天有效。' : 'Valid for 30 days after claiming.',
      action: zh ? '免费领取' : 'Claim for free' };
    const modelsPack = pane.getByRole('region', { name: banner.title });
    const accountPack = page.locator('#settings-account').getByRole('region', { name: banner.title });
    await send({ type: 'welcome-pack', banner });
    assert.equal(await accountPack.isVisible(), false);
    assert.equal(await modelsPack.isVisible(), true);
    assert.ok((await pane.locator('#settings-title').boundingBox()).y < (await modelsPack.boundingBox()).y);
    assert.ok((await modelsPack.boundingBox()).y < (await pane.locator('.settings-model-list').boundingBox()).y, 'Show the offer above the model list');
    assert.equal(await modelsPack.evaluate(pack => pack.scrollWidth <= pack.clientWidth), true, 'The offer fits narrow settings');
    assert.equal(await modelsPack.getByRole('button', { name: banner.action }).getAttribute('aria-describedby'), 'settings-models-welcome-description');
    await screenshot('welcome-pack');
    await modelsPack.getByRole('button', { name: banner.action }).click();
    assert.deepEqual(await page.evaluate(() => window.messages.at(-1)), { type: 'welcome-pack-claim', scope: banner.scope, revision: banner.revision });
    await send({ type: 'welcome-pack', banner: { ...banner, busy: true } });
    await page.locator('#settings-navigation [data-section="account"]').click();
    assert.equal(await modelsPack.isVisible(), false);
    assert.equal(await accountPack.isVisible(), true);
    assert.equal(await accountPack.getByRole('button').isDisabled(), true, 'Claim progress follows the account');
    await send({ type: 'welcome-pack' });
    assert.equal(await accountPack.isVisible(), false);
    await page.locator('#settings-navigation [data-section="models"]').click();
    assert.equal(await modelsPack.isVisible(), false);
    checks.push(`${language}/${theme}/${width}: welcome pack, plan offers and links, compact rows, offline brand icons, translucent hover, modal focus, save errors, secrets, built-in refresh races, grouped actions, search and short-window scrolling`);
    await page.close();
  }
  assert.deepEqual(errors, []); console.log(JSON.stringify({ checks, errors, screenshots: fileURLToPath(output) }, null, 2));
} finally { await browser.close(); }
