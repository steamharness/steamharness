import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { chromium } from '../upstream/vscode/node_modules/playwright/index.mjs';
import inventory from '../config/capabilities.json' with { type: 'json' };

const studio = fileURLToPath(new URL('../', import.meta.url));
const workspace = path.dirname(studio);
const cli = path.join(workspace, 'cli');
const web = path.join(cli, 'dist/web');
const proofDir = path.join(studio, '.studio/quick-parameters');
const { inspectLocalProjectStructure } = await import(pathToFileURL(path.join(workspace, 'core/dist/index.js')).href);
const report = inspectLocalProjectStructure({ projectDir: path.join(workspace, 'studio/build-in/build-in-developer-assistant') });
assert.deepEqual(report.diagnostics.violations, []);
assert.equal(report.params.some(field => field.name === 'contextWindow'), false);
const bundled = await build({ entryPoints: [path.join(cli, 'src/web/ui/parameter-actions.ts')], bundle: true,
  platform: 'browser', format: 'esm', write: false });
const script = bundled.outputFiles[0].text + `
  const parameters = ${JSON.stringify({ fields: report.params, paramLayout: report.paramLayout })};
  const state = { values: { model: 'long', provider: 'fixture', effort: parameters.fields.find(field => field.name === 'effort').defaultValue, permissionPolicy: '' }, states: {
    model: { resolvedOptions: [{ value: 'long', label: 'MiniMax-M3.1-Flash-Preview' }, { value: 'short', label: 'Short' }] },
    effort: { options: { persistent: { visible: false } } },
    provider: { visible: false, resolvedOptions: [{ value: 'fixture', label: 'Fixture' }] }
  }, disabled: false, loading: false };
  parameters.fields.find(field => field.name === 'permissionPolicy').userSettingValue = 'auto';
  parameters.fields.find(field => field.name === 'model').userSettingValue = 'long';
  parameters.fields.find(field => field.name === 'model').userModelSources = { long: 'system', short: 'third-party' };
  const openedSettings = [];
  const controls = new ParameterActions(document.querySelector('#parameter-actions'), { current: () => state,
    conversation: () => state.conversation,
    compaction: () => ({ disabled: state.disabled, queued: false, run() { state.compactions = (state.compactions ?? 0) + 1; } }),
    onOpenUserSetting(key) { openedSettings.push(key); },
    fieldRoot() { throw new Error('Only Quick parameters are expected.'); },
    onChange(name, value) { state.values[name] = value; controls.update(); },
    onReset(names) { for (const name of names) { const field = parameters.fields.find(field => field.name === name); state.values[name] = field ? (field.defaultValue ?? '') : ''; } controls.update(); }
  });
  controls.render(parameters);
  window.quick = { controls, state, parameters, openedSettings };
`;
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="/codicons/codicon.css"><link rel="stylesheet" href="/workflow-ui.css">
  <style>:root { --vscode-editor-background: #fff; --vscode-editor-foreground: #202124; --vscode-font-family: system-ui;
    --vscode-descriptionForeground: #747474; --vscode-panel-border: #ddd; --vscode-textLink-foreground: #006bc2;
    --vscode-toolbar-hoverBackground: #eee; } main { width: 100%; max-width: 760px; height: 100vh; margin: 0 auto; padding: 12px; justify-content: flex-end; }
  </style></head><body><main><section class="composer"><textarea rows="2" placeholder="Write anything"></textarea>
  <div class="composer-toolbar"><div class="run-options"><button class="icon-button" aria-label="Add attachment"><span class="codicon codicon-attach"></span></button>
  <div id="parameter-actions" class="parameter-actions"></div></div><div class="composer-actions"><button class="send-button" aria-label="Send"><span class="codicon codicon-arrow-up"></span></button></div></div>
  </section></main><script type="module" src="/quick-ui.js"></script></body></html>`;
const server = createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    if (pathname === '/') { response.setHeader('Content-Type', 'text/html'); response.end(html); return; }
    if (pathname === '/quick-ui.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(script); return; }
    const file = path.resolve(web, '.' + pathname);
    if (!file.startsWith(web + path.sep)) { response.writeHead(404); response.end(); return; }
    response.setHeader('Content-Type', file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : 'font/ttf');
    response.end(await fs.readFile(file));
  } catch { response.writeHead(404); response.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
await fs.mkdir(proofDir, { recursive: true });
let browser;
const errors = [];
const proof = [];
try {
  browser = await chromium.launch({ channel: process.env.STEAMHARNESS_UI_BROWSER ?? 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 700 } });
  page.on('pageerror', error => errors.push(error.message));
  const assertPermissionMenu = async (language = 'en') => {
    assert.deepEqual(await page.locator('.quick-permission-label').allTextContents(),
      language === 'en' ? ['Read only', 'Workspace', 'Auto approve'] : ['只读', '工作区', '自动批准']);
    assert.equal(await page.locator('.quick-permission-icon.codicon-lock').count(), 1);
    assert.equal(await page.locator('.quick-permission-icon.codicon-shield').count(), 1);
    assert.equal(await page.locator('.quick-permission-icon.codicon-zap').count(), 1);
    assert.equal(await page.locator('.quick-permission-note').innerText(),
      language === 'en' ? 'Only applies to this conversation.' : '本权限仅作用于此对话。');
    assert.equal(await page.locator('[data-focus-key=manage-permission]').innerText(),
      language === 'en' ? 'Change default' : '修改默认');
    assert.equal(await page.locator('.quick-permission-badge').count(), 1);
    assert.equal(await page.locator('.quick-param-row, .quick-detail-heading, .quick-detail').count(), 0);
    assert.equal(await page.locator('.quick-panel').count(), 1);
    const options = await page.locator('.quick-options-list').evaluate(list => {
      const bounds = list.getBoundingClientRect();
      return { bounds: { top: bounds.top, bottom: bounds.bottom, left: bounds.left, right: bounds.right },
        rows: [...list.children].map(option => {
          const box = option.getBoundingClientRect(); return { top: box.top, bottom: box.bottom, left: box.left, right: box.right };
        }) };
    });
    assert.ok(options.rows.every(row => row.top >= options.bounds.top - 1 && row.bottom <= options.bounds.bottom + 1
      && row.left >= options.bounds.left - 1 && row.right <= options.bounds.right + 1), JSON.stringify(options));
  };
  await page.goto(`http://127.0.0.1:${server.address().port}/?projectLocale=en`);
  await page.waitForFunction(() => window.quick && [...document.querySelectorAll('.param-action')].every(button => button.dataset.iconOnly === 'false'));
  await page.evaluate(() => document.fonts.ready);
  assert.equal(await page.locator('.param-action').count(), 3);
  assert.equal(await page.locator('[data-action-id=effort] .codicon-lightbulb').count(), 1);
  assert.equal(await page.locator('[data-action-id=model] .model-brand-minimax').count(), 1);
  assert.equal(await page.locator('[data-action-id=permission] .codicon-zap').count(), 1);
  assert.equal(await page.locator('.param-action .codicon-chevron-up').count(), 0);
  assert.equal(await page.locator('[data-action-id=permission]').innerText(), 'Auto approve');
  assert.equal(await page.evaluate(() => [...document.fonts].some(font => font.family === 'codicon' && font.status === 'loaded')), true);
  assert.equal(await page.locator('.param-action > .codicon').evaluateAll(icons => icons.every(icon => {
    const glyph = getComputedStyle(icon, '::before');
    return glyph.content !== 'none' && glyph.content !== 'normal' && glyph.fontFamily === 'codicon';
  })), true);
  await page.screenshot({ path: path.join(proofDir, 'desktop.png') });
  // Assistant permissions now default to editable per-conversation mode with a top-right "Change default" shortcut.
  await page.locator('[data-action-id=permission]').click();
  await assertPermissionMenu('en');
  assert.equal(await page.locator('[role=option][aria-selected=true]').count(), 1);
  assert.equal(await page.locator('[role=option][aria-selected=true] .quick-permission-label').innerText(), 'Auto approve');
  assert.equal(await page.locator('[role=option][aria-selected=true]').evaluate(option => document.activeElement === option), true);
  assert.equal(await page.locator('[role=option][aria-selected=true]').evaluate(option => {
    const check = option.querySelector('.quick-option-check .codicon-check');
    const text = option.querySelector('.quick-option-copy');
    const inactive = option.parentElement.querySelector('[aria-selected=false]');
    return check.getBoundingClientRect().left >= text.getBoundingClientRect().right
      && getComputedStyle(check).color === getComputedStyle(option).color
      && getComputedStyle(option).backgroundColor !== getComputedStyle(inactive).backgroundColor;
  }), true);
  assert.ok((await page.locator('#parameter-popover').boundingBox()).width <= 320);
  await page.screenshot({ path: path.join(proofDir, 'permission-desktop.png') });
  // Clicking "Change default" closes the popover and opens Studio permission settings.
  await page.locator('[data-focus-key=manage-permission]').click();
  assert.equal(await page.locator('#parameter-popover').isHidden(), true);
  assert.deepEqual(await page.evaluate(() => window.quick.openedSettings), ['agent.permissionPolicy']);
  await page.locator('[data-action-id=permission]').click();
  await page.getByRole('option', { name: 'Read only', exact: false }).click();
  assert.equal(await page.locator('#parameter-popover').isHidden(), true);
  assert.equal(await page.locator('[data-action-id=permission] .codicon-lock').count(), 1);
  assert.equal(await page.locator('[data-action-id=permission]').getAttribute('title'), 'Permission: Read only');
  assert.equal(await page.locator('[data-action-id=permission]').evaluate(button => document.activeElement === button), true);
  await page.locator('[data-action-id=permission]').click();
  await page.locator('.quick-reset').click();
  assert.equal(await page.locator('[role=option][aria-selected=true] .quick-permission-label').innerText(), 'Auto approve');
  assert.equal(await page.locator('[data-action-id=permission] .codicon-zap').count(), 1);
  assert.equal(await page.locator('.quick-param-row, .quick-detail-heading').count(), 0);
  await page.keyboard.press('Escape');
  proof.push('Desktop Permission opens all three choices with icons, conversation scope notice, From settings badge, and Change default shortcut.');
  const expanded = await page.locator('#parameter-actions').evaluate(container => {
    const [ai, effort, permission] = container.children;
    return { chrome: document.querySelector('main').getBoundingClientRect().width - container.clientWidth,
      ai: ai.getBoundingClientRect().width, effort: effort.getBoundingClientRect().width, permission: permission.getBoundingClientRect().width };
  });
  const middleWidth = expanded.chrome + expanded.ai + expanded.effort + 8 + (32 + expanded.permission) / 2;
  await page.evaluate(width => { document.querySelector('main').style.width = width + 'px'; }, middleWidth);
  await page.waitForFunction(() => document.querySelector('[data-action-id=model]').dataset.iconOnly === 'false'
    && document.querySelector('[data-action-id=permission]').dataset.iconOnly === 'true');
  await page.screenshot({ path: path.join(proofDir, 'right-icon.png') });
  proof.push('Rightmost Quick text collapses first while AI keeps its selected values.');
  await page.evaluate(() => { document.querySelector('main').style.width = ''; });
  for (const width of [390, 320, 240]) {
    await page.setViewportSize({ width, height: 700 });
    await page.waitForFunction(() => document.querySelector('[data-action-id=permission]').dataset.iconOnly === 'true');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const bounds = await page.locator('.composer-toolbar').evaluate(toolbar => ({ viewport: innerWidth, document: document.documentElement.scrollWidth,
      groups: [...toolbar.querySelectorAll('button')].filter(button => button.getClientRects().length).map(button => {
        const box = button.getBoundingClientRect();
        return { left: box.left, right: box.right, children: [...button.children].filter(child => child.getClientRects().length).map(child => {
          const rect = child.getBoundingClientRect(); return { left: rect.left, right: rect.right };
        }) };
      }) }));
    assert.ok(bounds.document <= bounds.viewport, JSON.stringify(bounds));
    assert.ok(bounds.groups.every(button => button.left >= 0 && button.right <= width
      && button.children.every(child => child.left >= button.left && child.right <= button.right + 1)), JSON.stringify(bounds));
    assert.ok(bounds.groups.every((button, index) => index === 0 || bounds.groups[index - 1].right <= button.left + 1), JSON.stringify(bounds));
    await page.screenshot({ path: path.join(proofDir, `narrow-${width}.png`) });
    proof.push(`${width}px: controls fit and remain separated from the send button.`);
  }
  assert.equal(await page.locator('[data-action-id=model]').getAttribute('data-icon-only'), 'true');
  await page.locator('[data-action-id=permission]').click();
  await assertPermissionMenu();
  const popup = await page.locator('#parameter-popover').boundingBox();
  assert.ok(popup.x >= 0 && popup.x + popup.width <= 240);
  await page.screenshot({ path: path.join(proofDir, 'permission-narrow.png') });
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.locator('[role=option]').nth(1).evaluate(option => document.activeElement === option), true);
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('#parameter-popover').isHidden(), true);
  assert.equal(await page.locator('[data-action-id=permission]').getAttribute('title'), 'Permission: Workspace');
  await page.locator('[data-action-id=model]').click();
  assert.equal(await page.locator('.quick-param-row').count(), 0);
  assert.equal(await page.locator('.quick-panel').count(), 1);
  assert.equal(await page.locator('[role=option]').count(), 2);
  await page.getByRole('option', { name: 'Short', exact: true }).click();
  assert.match(await page.locator('[data-action-id=model]').getAttribute('aria-label'), /Short/);
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1280, height: 700 });
  await page.waitForFunction(() => [...document.querySelectorAll('.param-action')].every(button => button.dataset.iconOnly === 'false'));
  assert.match(await page.locator('[data-action-id=model]').innerText(), /Short/);
  assert.equal(await page.locator('[data-action-id=permission]').innerText(), 'Workspace');
  proof.push('Collapsed icons still select values, preserve tooltips, and restore text at desktop width.');
  await page.locator('[data-action-id=effort]').click();
  assert.equal(await page.locator('.quick-model-group').count(), 0);
  assert.deepEqual(await page.locator('#parameter-popover [data-param=effort] [role=option]').evaluateAll(rows => rows.map(row => row.innerText.split('\n')[0])),
    ['Minimal', 'Low', 'Medium', 'High', 'Extra high', 'Max']);
  assert.equal(await page.locator('#parameter-popover [data-param=effort] [aria-selected=true]').innerText(), 'High');
  await page.locator('#parameter-popover').screenshot({ path: path.join(proofDir, 'effort.png') });
  await page.evaluate(() => {
    const { state, controls } = window.quick;
    state.states.model.resolvedOptions[1].description = 'gpt-6.3-astra';
    state.states.effort.options.persistent.visible = true;
    controls.update();
  });
  const persistent = page.locator('#parameter-popover [data-focus-key="option:persistent"]');
  assert.match(await persistent.innerText(), /24 h/);
  await persistent.click();
  assert.equal(await page.locator('[data-action-id=effort]').innerText(), 'Persistent');
  assert.equal(await page.evaluate(() => window.quick.state.values.effort), 'persistent');
  await page.locator('#parameter-popover').screenshot({ path: path.join(proofDir, 'persistent.png') });
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 375, height: 700 });
  await page.locator('[data-action-id=effort]').click();
  assert.ok(await page.locator('#parameter-popover').evaluate(element => {
    const rect = element.getBoundingClientRect();
    return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight;
  }));
  await page.screenshot({ path: path.join(proofDir, 'effort-compact.png') });
  await page.getByRole('option', { name: 'Low', exact: true }).click();
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1280, height: 700 });
  await page.waitForFunction(() => document.querySelector('[data-action-id=model]').dataset.iconOnly === 'false');
  assert.equal(await page.evaluate(() => window.quick.state.values.model), 'short');
  assert.equal(await page.evaluate(() => window.quick.state.values.effort), 'low');
  assert.match(await page.locator('[data-action-id=model]').innerText(), /Short/);

  // Verify compact model list + hover effort/context preview + clicking right pill -> Effort & Context Size config view.
  await page.evaluate(() => {
    const { state, controls, parameters } = window.quick;
    const modelField = parameters.fields.find(field => field.name === 'model');
    modelField.userModelSources = { gemini: 'system', long: 'system', short: 'system' };
    modelField.userModelContextWindows = {
      gemini: { defaultWindow: 1_000_000, options: [] },
      short: { defaultWindow: 272_000, options: [272_000, 1_000_000] },
      long: { defaultWindow: 272_000, options: [272_000, 1_000_000] },
    };
    modelField.userModelCosts = {
      gemini: { input: 1.25, output: 10, cacheRead: 0.3125, cacheWrite: 1.5625 },
      short: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 3.125,
        longContext: { threshold: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 } },
      long: { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 2.1875 },
    };
    state.states.model.resolvedOptions = [
      { value: 'gemini', label: 'Gemini 4 Hydrogen', description: 'gemini-4-hydrogen' },
      { value: 'long', label: 'GPT-6.2 Sol', description: 'gpt-6.2-sol' },
      { value: 'short', label: 'GPT-6.3 Astra', description: 'gpt-6.3-astra' },
    ];
    state.values.effort = 'medium';
    state.values.contextWindow = '';
    controls.render(parameters);
  });
  assert.equal(await page.locator('[data-action-id=effort]').innerText(), 'Medium · 272K');
  await page.locator('[data-action-id=model]').click();
  assert.equal(await page.locator('[data-focus-key="config:short"] .quick-model-meta-text').innerText(), 'Medium · 272K');
  assert.equal(await page.locator('[data-focus-key="config:gemini"]').isHidden(), true);
  await page.screenshot({ path: path.join(proofDir, 'model-compact-en.png') });
  // Hovering an unselected model reveals its effort and context size on the right.
  await page.locator('[data-focus-key="option:gemini"]').hover();
  assert.equal(await page.locator('[data-focus-key="config:gemini"]').isVisible(), true);
  assert.equal(await page.locator('[data-focus-key="config:gemini"] .quick-model-meta-text').innerText(), 'Medium · 1M');
  await page.screenshot({ path: path.join(proofDir, 'model-compact-hover-unselected-en.png') });
  // Clicking the model name area confirms/selects directly and closes.
  await page.locator('[role=option][aria-selected=true]').click();
  assert.equal(await page.locator('#parameter-popover').isHidden(), true);
  // Reopen and click the right config pill to enter Effort & Context config.
  await page.locator('[data-action-id=model]').click();
  await page.locator('[data-focus-key="config:short"]').hover();
  await page.screenshot({ path: path.join(proofDir, 'model-compact-hover-en.png') });
  await page.locator('[data-focus-key="config:short"]').click();
  assert.equal(await page.locator('.quick-model-config-title').innerText(), 'GPT-6.3 Astra');
  assert.equal(await page.locator('[data-param=contextWindow] [role=option]').count(), 2);
  assert.deepEqual(await page.locator('.quick-pricing-table thead th').allInnerTexts(), ['≤ 272,000', '> 272,000']);
  assert.deepEqual(await page.locator('.quick-pricing-table tbody td').allInnerTexts(), ['$2.5', '$5', '$15', '$22.5', '$0.25', '$0.5', '$3.125', '$6.25']);
  await page.screenshot({ path: path.join(proofDir, 'model-config-en.png') });
  await page.locator('[data-focus-key="pricing-toggle"]').click();
  assert.equal(await page.locator('.quick-pricing-body').isHidden(), true);
  await page.locator('[data-focus-key="pricing-toggle"]').click();
  assert.equal(await page.locator('.quick-pricing-body').isVisible(), true);
  await page.locator('[data-focus-key="context:1000000"]').click();
  assert.equal(await page.evaluate(() => window.quick.state.values.contextWindow), '1000000');
  assert.equal(await page.locator('[data-action-id=effort]').innerText(), 'Medium · 1M');
  assert.deepEqual(await page.locator('.quick-pricing-table thead th').allInnerTexts(), ['≤ 272,000', '> 272,000']);
  await page.locator('[data-focus-key=back]').click();
  assert.equal(await page.locator('[data-focus-key="config:short"] .quick-model-meta-text').innerText(), 'Medium · 1M');
  // Opening config for a single-window model (1M) still displays the Context size section read-only.
  await page.locator('[data-focus-key="option:gemini"]').hover();
  await page.locator('[data-focus-key="config:gemini"]').click();
  assert.equal(await page.locator('.quick-model-config-title').innerText(), 'Gemini 4 Hydrogen');
  assert.equal(await page.locator('[data-param=contextWindow][data-readonly=true]').isVisible(), true);
  assert.equal(await page.locator('[data-param=contextWindow] [role=option]').count(), 0);
  assert.equal(await page.locator('[data-param=contextWindow] .quick-segment-readonly').innerText(), '1M');
  const contextBefore = await page.evaluate(() => window.quick.state.values.contextWindow);
  await page.locator('[data-param=contextWindow] .quick-segment-readonly').click();
  assert.equal(await page.evaluate(() => window.quick.state.values.contextWindow), contextBefore);
  await page.screenshot({ path: path.join(proofDir, 'model-config-single-context-en.png') });
  await page.keyboard.press('Escape');
  proof.push('Compact model pill pairs effort & context size; hovering unselected rows previews their effort & context, clicking model name selects directly, and clicking the right pill enters effort/context config.');
  assert.deepEqual(inventory.accountAndModels.modelSwitchConfirmation, {
    requiresConversation: true, repeatSelection: 'sameModel', returnToPrevious: 'direct', compactAction: 'runOrQueue',
    afterCompaction: 'directUntilNextMessage',
  });
  for (const language of ['en', 'zh-CN']) {
    for (const theme of ['light', 'dark']) {
      for (const width of [1280, 640, 360, 280]) {
        await page.setViewportSize({ width, height: 700 });
        await page.goto(`http://127.0.0.1:${server.address().port}/?projectLocale=${language}`);
        await page.waitForFunction(() => !!window.quick);
        await page.evaluate(theme => {
          const root = document.documentElement;
          root.style.setProperty('--vscode-editor-background', theme === 'dark' ? '#202124' : '#fff');
          root.style.setProperty('--vscode-editor-foreground', theme === 'dark' ? '#eee' : '#202124');
          root.style.setProperty('--vscode-toolbar-hoverBackground', theme === 'dark' ? '#383a3e' : '#eee');
          const { state, controls, parameters } = window.quick;
          parameters.fields.find(field => field.name === 'permissionPolicy').userSetting.mode = 'fixed';
          state.values.permissionPolicy = 'workspace'; state.disabled = true; state.loading = true; controls.render(parameters);
        }, theme);
        const trigger = page.locator('[data-action-id=permission]');
        assert.match(await trigger.getAttribute('title'), language === 'en' ? /Auto approve/ : /自动批准/);
        assert.ok((await trigger.getAttribute('title')).includes(language === 'en' ? 'Change in user settings' : '在用户设置中修改'));
        assert.equal(await trigger.isEnabled(), true);
        await trigger.press('Enter');
        assert.deepEqual(await page.evaluate(() => window.quick.openedSettings), ['agent.permissionPolicy']);
        assert.equal(await page.locator('#parameter-popover').isHidden(), true);
        await page.evaluate(() => {
          const { state, controls, parameters } = window.quick;
          state.disabled = false; state.loading = false; state.values.permissionPolicy = '';
          const field = parameters.fields.find(field => field.name === 'permissionPolicy');
          field.userSetting.mode = 'default'; field.userSettingValue = 'read-only'; controls.render(parameters);
        });
        await trigger.click(); await assertPermissionMenu(language);
        assert.equal(await page.locator('[role=option][aria-selected=true] .quick-permission-label').innerText(), language === 'en' ? 'Read only' : '只读');
        if (language === 'zh-CN' && width === 1280) {
          await page.screenshot({ path: path.join(proofDir, `permission-${language}-${theme}.png`) });
        }
        await page.locator('[data-focus-key="option:workspace"]').click();
        await page.evaluate(() => {
          const { controls, parameters } = window.quick;
          parameters.fields.find(field => field.name === 'permissionPolicy').userSettingValue = 'auto'; controls.update();
        });
        assert.match(await trigger.getAttribute('title'), language === 'en' ? /Workspace/ : /工作区/);
        await trigger.click();
        assert.equal(await page.locator('.quick-reset').innerText(), language === 'en' ? 'Reset to user settings' : '恢复用户设置');
        await page.locator('.quick-reset').click();
        assert.equal(await page.evaluate(() => window.quick.state.values.permissionPolicy), '');
        assert.equal(await page.locator('[role=option][aria-selected=true] .quick-permission-label').innerText(), language === 'en' ? 'Auto approve' : '自动批准');
        await page.screenshot({ path: path.join(proofDir, `binding-${language}-${theme}-${width}.png`) });
        await page.keyboard.press('Escape');
        proof.push(`${language}/${theme}/${width}px: fixed policies open settings by keyboard; editable defaults retain three choices, preserve overrides, and reset to the latest user policy.`);
        await page.evaluate(() => {
          const { state, controls, parameters } = window.quick;
          parameters.fields.find(field => field.name === 'model').userSettingValue = '';
          state.values.model = ''; state.states.model = { resolvedOptions: [] }; state.disabled = true; controls.update();
        });
        const model = page.locator('[data-action-id=model]');
        const setup = language === 'en' ? 'Configure model' : '配置模型';
        assert.ok((await model.getAttribute('aria-label')).includes(setup));
        assert.ok((await model.getAttribute('title')).includes(language === 'en'
          ? 'No available models. Open Settings to add a model.' : '暂无可用模型，请前往设置添加模型。'));
        assert.equal(await model.isEnabled(), true);
        if (await model.getAttribute('data-icon-only') === 'false') assert.equal(await model.innerText(), setup);
        await page.screenshot({ path: path.join(proofDir, `empty-models-${language}-${theme}-${width}.png`) });
        await model.press('Enter');
        assert.equal(await page.locator('#parameter-popover').isHidden(), true);
        assert.deepEqual(await page.evaluate(() => window.quick.openedSettings), ['agent.permissionPolicy', 'agent.model']);
        await page.evaluate(() => {
          const { state, controls, parameters } = window.quick;
          parameters.fields.find(field => field.name === 'model').userSettingValue = 'saved';
          state.states.model = { resolvedOptions: [{ value: 'saved', label: 'Saved user model' }] }; state.disabled = false; controls.update();
        });
        await model.click();
        assert.equal(await page.getByRole('option', { name: 'Saved user model' }).count(), 1);
        assert.deepEqual(await page.evaluate(() => window.quick.openedSettings), ['agent.permissionPolicy', 'agent.model']);
        await page.keyboard.press('Escape');
        proof.push(`${language}/${theme}/${width}px: empty models show localized setup guidance and open settings directly; adding a model restores the list.`);
        await page.evaluate(() => {
          const { state, controls, parameters } = window.quick;
          const field = parameters.fields.find(field => field.name === 'model');
          const builtins = Array.from({ length: 16 }, (_, index) => ({ value: `system-${index}`, label: `Built-in Model ${index}` }));
          field.userModelSources = { saved: 'third-party', ...Object.fromEntries(builtins.map(model => [model.value, 'system'])) };
          state.states.model = { resolvedOptions: [{ value: 'saved', label: 'Saved user model' }, ...builtins] };
          state.loading = false; controls.update();
        });
        await model.click();
        assert.deepEqual(await page.locator('.quick-model-group').allTextContents(), language === 'en' ? ['Built-in models', 'Custom models'] : ['内置模型', '自定义模型']);
        assert.equal(await page.locator('.quick-param-row, .quick-detail').count(), 0);
        assert.equal(await page.locator('[role=option]').count(), 17);
        assert.ok((await page.locator('#parameter-popover').boundingBox()).width <= 320);
        assert.equal(await page.locator('.quick-options-list').evaluate(list => list.scrollHeight > list.clientHeight), true);
        assert.equal(await page.locator('[role=option][aria-selected=true] .quick-option-copy > span').innerText(), 'Saved user model');
        await page.screenshot({ path: path.join(proofDir, `model-groups-${language}-${theme}-${width}.png`) });
        const addModel = page.getByRole('menuitem', { name: language === 'en' ? 'Add model' : '添加模型', exact: true });
        assert.equal(await addModel.isVisible(), true);
        await addModel.click();
        assert.equal(await page.evaluate(() => window.quick.openedSettings.at(-1)), 'agent.model');
        assert.equal(await page.locator('#parameter-popover').isHidden(), true);
        if (language === 'zh-CN' && width === 1280) {
          await page.evaluate(() => {
            const { state, controls, parameters } = window.quick;
            const field = parameters.fields.find(field => field.name === 'model');
            field.userModelContextWindows = {
              saved: { defaultWindow: 272_000, options: [272_000, 1_000_000] },
              'system-0': { defaultWindow: 1_000_000, options: [] },
            };
            field.userModelCosts = {
              saved: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 3.125,
                longContext: { threshold: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 } },
              'system-0': { input: 1.25, output: 10, cacheRead: 0.3125, cacheWrite: 1.5625 },
            };
            state.states.model.resolvedOptions[0] = { value: 'saved', label: 'GPT-6.3 Astra', description: 'gpt-6.3-astra' };
            state.states.model.resolvedOptions[1] = { value: 'system-0', label: 'Gemini 4 Hydrogen', description: 'gemini-4-hydrogen' };
            state.values.effort = 'medium';
            state.values.contextWindow = '';
            controls.render(parameters);
          });
          await model.click();
          await page.locator('[data-focus-key="option:system-0"]').hover();
          assert.equal(await page.locator('[data-focus-key="config:system-0"] .quick-model-meta-text').innerText(), '中等 · 1M');
          await page.screenshot({ path: path.join(proofDir, `model-compact-${language}-${theme}.png`) });
          await page.locator('[data-focus-key="config:saved"]').click();
          assert.deepEqual(await page.locator('#parameter-popover [data-param=effort] [role=option]').allInnerTexts(),
            ['最低', '低', '中等', '高', '极高', '最大值']);
          assert.equal(await page.locator('.quick-pricing-table caption').innerText(), '单次请求的输入 Token 数，含缓存读写');
          await page.screenshot({ path: path.join(proofDir, `model-config-${language}-${theme}.png`) });
          await page.keyboard.press('Escape');
          await page.evaluate(() => {
            const { state, controls, parameters } = window.quick;
            const field = parameters.fields.find(field => field.name === 'model');
            field.userSettingValue = '';
            field.userModelSources = {};
            field.userUnavailableModels = [
              { model: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
              { model: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' },
              { model: 'claude-sonnet-5', name: 'Claude Sonnet 5', temporarilyUnavailable: true },
            ];
            state.values.model = '';
            state.states.model = { resolvedOptions: [] };
            controls.render(parameters);
          });
          await model.click();
          assert.equal(await page.locator('#parameter-popover .quick-model-unavailable').count(), 3);
          await page.screenshot({ path: path.join(proofDir, `model-no-quota-${language}-${theme}.png`) });
          await page.keyboard.press('Escape');
        }
        proof.push(`${language}/${theme}/${width}px: grouped model list scrolls with a fixed add-model action; effort and context open in the model config panel.`);

        await page.evaluate(() => {
          const { state, controls, parameters } = window.quick;
          const field = parameters.fields.find(field => field.name === 'model');
          field.userSettingValue = 'sonnet';
          field.userModelSources = { sonnet: 'system', neon: 'system', sol: 'system' };
          field.userUnavailableModels = [{ model: 'claude-opus-5-6', name: 'Claude Opus 5.6' }];
          field.userModelContextWindows = { sonnet: { defaultWindow: 1_000_000, options: [] } };
          state.conversation = { messages: [{ role: 'assistant', content: 'Done', status: 'success' }] };
          state.values.model = '';
          state.states.model = { resolvedOptions: [
            { value: 'sonnet', label: 'Claude Sonnet 5.6', description: 'claude-sonnet-5-6' },
            { value: 'neon', label: 'Gemini 4 Neon', description: 'gemini-4-neon' },
            { value: 'sol', label: 'GPT-6.2 Sol', description: 'gpt-6.2-sol' },
          ] };
          controls.render(parameters);
        });
        const notice = page.locator('.model-switch-notice');
        const neon = page.locator('[data-option-value=neon]');
        const sol = page.locator('[data-option-value=sol]');
        await model.click();
        await neon.click();
        assert.match(await notice.innerText(), language === 'en' ? /context cache/ : /上下文缓存/);
        assert.equal(await page.locator('[data-option-value=sonnet]').getAttribute('aria-selected'), 'true');
        const list = await page.locator('.quick-model-panel').boundingBox();
        const box = await notice.boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= 700);
        assert.ok(width >= 640 ? box.x >= list.x + list.width : box.y + box.height <= list.y);
        const switchButton = notice.locator('.primary');
        await switchButton.hover();
        assert.ok(await switchButton.evaluate(button => {
          const sample = document.createElement('span');
          sample.style.backgroundColor = 'var(--primary-hover)';
          button.append(sample);
          const matches = getComputedStyle(button).backgroundColor === getComputedStyle(sample).backgroundColor;
          sample.remove();
          return matches;
        }), 'The Switch button must retain the primary hover contrast.');
        await page.screenshot({ path: path.join(proofDir, `model-switch-${language}-${theme}-${width}.png`) });
        await sol.click();
        assert.match(await notice.innerText(), /GPT-6.2 Sol/);
        assert.equal(await page.locator('[data-option-value=sonnet]').getAttribute('aria-selected'), 'true');
        assert.equal(await neon.getAttribute('data-pending-switch'), null);
        assert.equal(await sol.getAttribute('data-pending-switch'), 'true');
        await sol.click();
        assert.equal(await page.evaluate(() => window.quick.state.values.model), 'sol');
        assert.equal(await notice.count(), 0);
        await model.click();
        await neon.click();
        await notice.getByRole('button', { name: language === 'en' ? 'Close' : '关闭' }).click();
        assert.equal(await page.evaluate(() => window.quick.state.values.model), 'sol');
        assert.equal(await neon.isVisible(), true);
        await neon.press('Enter');
        assert.match(await notice.innerText(), /Gemini 4 Neon/);
        await notice.getByRole('button', { name: language === 'en' ? 'Switch' : '切换', exact: true }).click();
        assert.equal(await page.evaluate(() => window.quick.state.values.model), 'neon');
        assert.equal(await page.locator('#parameter-popover').isHidden(), true);
        await model.click();
        await page.locator('[data-option-value=sonnet]').click();
        assert.match(await notice.innerText(), /Claude Sonnet 5.6/);
        await sol.click();
        assert.equal(await notice.count(), 0);
        assert.equal(await page.evaluate(() => window.quick.state.values.model), 'sol');
        await model.click();
        await page.locator('[data-option-value=sonnet]').dblclick();
        assert.equal(await page.evaluate(() => window.quick.state.values.model), 'sonnet');
        assert.equal(await page.locator('#parameter-popover').isHidden(), true);
        proof.push(`${language}/${theme}/${width}px: repeat the same model to switch, or return to the previous model directly.`);
        await model.click();
        await neon.click();
        assert.equal(await notice.isVisible(), true);
        await page.evaluate(() => {
          const { state, controls } = window.quick;
          state.conversation.messages[0].items = [
            { content: { type: 'compaction', status: 'success', auto: false, summary: 'Saved context' },
              metadata: { kind: 'agent-part', partType: 'compaction', status: 'success' } },
            { display: { type: 'ring', placement: 'composer-right' }, content: { value: 20, total: 1000 } },
          ];
          controls.update();
        });
        assert.equal(await notice.count(), 0);
        assert.equal(await page.evaluate(() => window.quick.state.values.model), 'sonnet');
        await neon.click();
        assert.equal(await page.evaluate(() => window.quick.state.values.model), 'neon');
        await page.evaluate(() => {
          const { state, controls } = window.quick;
          state.conversation.messages.push({ role: 'user', content: 'Continue' });
          controls.update();
        });
        await model.click();
        await sol.click();
        assert.match(await notice.innerText(), /GPT-6.2 Sol/);
        await notice.getByRole('button', { name: language === 'en' ? 'Compact' : '压缩', exact: true }).click();
        assert.deepEqual(await page.evaluate(() => [window.quick.state.compactions, window.quick.state.values.model]), [1, 'neon']);
        assert.equal(await page.locator('#parameter-popover').isHidden(), true);
        proof.push(`${language}/${theme}/${width}px: a summary dismisses the warning and allows direct switching until the next message.`);
      }
    }
  }
  assert.equal(inventory.conversationQueue.manualCompaction && inventory.conversationQueue.waitForCompaction, true);
  assert.deepEqual(inventory.conversationQueue.messageDetails, ['model', 'effort']);
  assert.deepEqual(inventory.conversationQueue.compactionDetails, ['model']);
  assert.equal(report.conversation.inputQueue.enabled, true);
  const queuePage = await browser.newPage({ viewport: { width: 620, height: 440 } });
  queuePage.on('pageerror', error => errors.push(error.message));
  queuePage.setDefaultTimeout(6000);
  await queuePage.route('**/queue?*', route => route.fulfill({ contentType: 'text/html; charset=utf-8',
    body: '<!doctype html><link rel="stylesheet" href="/theme.css"><link rel="stylesheet" href="/codicons/codicon.css">'
      + '<link rel="stylesheet" href="/workflow-ui.css"><body><div id="app"></div><script src="/workflow-ui.js"></script></body>' }));
  await queuePage.addInitScript(({ commands, inputQueue }) => {
    const project = { id: 'app', uri: 'file:///app', name: 'Bot', folderPath: '/app', projectType: 'bot', entrypoints: [],
      fields: [
        { name: 'model', type: 'string', control: 'select', panel: 'auxiliary', defaultValue: 'sonnet',
          options: [{ value: 'sonnet', label: 'Claude Sonnet 5.6' }, { value: 'opus', label: 'Claude Opus 5.6' }] },
        { name: 'effort', flag: '--effort', type: 'string', control: 'select', panel: 'auxiliary', defaultValue: 'high',
          options: [{ value: 'high' }, { value: 'xhigh' }] },
      ],
      paramLayout: { actions: ['model', 'effort'].map(name => ({ kind: 'quick', id: name, label: name, params: [name], summary: [name] })) },
      entries: [{ entryId: 'main', name: 'Bot', type: 'bot', root: '.', entry: 'index.ts' }], entryId: 'main', defaultEntry: 'main',
      conversation: { commands, inputQueue } };
    const queuedInputs = new URLSearchParams(location.search).has('switch')
      ? [{ id: 'prior', text: 'Check the latest changes', hostQueued: true, params: { model: 'opus', effort: 'xhigh' }, attachments: [], createdAt: 1 }] : [];
    const session = { id: 'current', title: 'Bot', activeRunId: 'run', queuedInputs, messages: [
      { id: 'reply', role: 'assistant', content: '', status: 'running', runId: 'run' },
    ] };
    const state = { type: 'state', project, sessions: [session], activeId: session.id, serverInstanceId: 'server', running: true };
    const emit = data => requestAnimationFrame(() => dispatchEvent(new MessageEvent('message', { data: structuredClone(data) })));
    window.acquireVsCodeApi = () => ({ getState() {}, setState() {}, postMessage(message) {
      if (message.type === 'ready') emit(state);
      if (message.type === 'command' && message.command === 'compact') {
        queuedInputs.push({ id: message.requestId, text: '/compact', hostQueued: true, params: message.params, attachments: [], createdAt: Date.now() });
        emit(state);
        emit({ type: 'command-executed', sessionId: session.id, command: 'compact', requestId: message.requestId });
      }
    } });
  }, report.conversation);
  for (const locale of ['zh-CN', 'en']) {
    await queuePage.goto(`http://127.0.0.1:${server.address().port}/queue?projectLocale=${locale}`);
    const draft = locale === 'en' ? 'Next question' : '下一条问题';
    const input = queuePage.locator('#message');
    await input.fill(draft + ' /');
    const compact = queuePage.locator('#slash-menu [data-command=compact]');
    await compact.waitFor();
    assert.equal(await compact.isEnabled(), true);
    assert.equal(await queuePage.locator('#slash-menu [data-command=export]').isDisabled(), true);
    await compact.click();
    const row = queuePage.locator('#input-queue .queued-input');
    assert.match(await row.innerText(), locale === 'en' ? /Compact context/ : /压缩上下文/);
    assert.equal(await row.locator('.queue-send').isDisabled(), true);
    assert.equal(await row.locator('.queue-remove').isEnabled(), true);
    assert.equal(await input.inputValue(), draft + ' ');
    await queuePage.screenshot({ path: path.join(proofDir, `queued-compaction-${locale}.png`) });
    await queuePage.goto(`http://127.0.0.1:${server.address().port}/queue?switch&projectLocale=${locale}`);
    await input.fill(draft);
    const model = queuePage.locator('[data-action-id=model]');
    await model.click();
    await queuePage.locator('[data-option-value=opus]').click();
    await queuePage.locator('.model-switch-compact').click();
    await row.nth(1).waitFor();
    assert.equal(await row.count(), 2);
    assert.equal(await row.first().locator('.queued-input-model').innerText(), 'Claude Opus 5.6');
    assert.equal(await row.first().locator('.queued-input-effort').innerText(), locale === 'en' ? 'Extra high' : '极高');
    assert.equal(await row.last().locator('.queued-input-model').innerText(), 'Claude Sonnet 5.6');
    assert.equal(await row.last().locator('.queued-input-effort').isHidden(), true);
    assert.equal(await row.last().locator('.queue-send').isDisabled(), true);
    assert.ok((await model.getAttribute('aria-label')).includes('Claude Sonnet 5.6'));
    assert.equal(await input.inputValue(), draft);
    for (const width of [720, 360, 280]) {
      await queuePage.setViewportSize({ width, height: 610 });
      assert.equal(await row.evaluateAll(rows => rows.every(row => {
        const metadata = row.querySelector('.queued-input-metadata').getBoundingClientRect();
        const actions = row.querySelector('.queued-input-actions').getBoundingClientRect();
        return row.scrollWidth <= row.clientWidth && metadata.width > 0 &&
          (metadata.right <= actions.left || metadata.top >= actions.bottom);
      })), true);
      await queuePage.screenshot({ path: path.join(proofDir, `switch-queue-${locale}-${width}.png`) });
    }
    proof.push(`${locale}: Compact queues one summary using the current model and keeps the earlier message's model and effort.`);
  }
  await queuePage.close();
  assert.deepEqual(errors, []);
  await fs.writeFile(path.join(proofDir, 'proof.json'), JSON.stringify({ proof, errors }, null, 2));
  console.log(JSON.stringify({ proof, errors, proofDir }));
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
