export function storeFixture(zh) {
  const t = (en, cn) => (zh ? cn : en);
  const checklist = {
    id: "checklist",
    name: t("Release checklist", "发布检查清单"),
    projectType: "workflow",
    version: "0.1.0",
    summary: t(
      "Turn release tasks into a Markdown checklist.",
      "将发布事项整理成一份可逐项核对的 Markdown 清单。",
    ),
    description: t(
      "Enter one task per line. The workflow groups your tasks into a **Markdown checklist** for the release review.\n\n## Usage\n\n1. Open the workflow entry.\n2. Add the tasks and run the workflow.\n3. Review the output before publishing.",
      "每行输入一项发布事项。工作流会把这些事项整理成一份 **Markdown 检查清单**，供发布前核对。\n\n## 使用方法\n\n1. 打开工作流入口。\n2. 逐行输入本次发布事项并运行。\n3. 在结果中逐项检查，确认后再发布。",
    ),
    entryTypes: ["workflow"],
    projectEntries: [
      {
        name: t("Generate checklist", "生成检查清单"),
        type: "workflow",
        primary: true,
      },
    ],
    updatedAt: "2026-11-18T05:00:00Z",
    images: ["/store-preview/workflow-result.png", "/store-preview/start.png"],
  };
  const items = [
    {
      id: "notes",
      name: t("Notes assistant", "笔记助手"),
      projectType: "bot",
      version: "1.0.0",
      description: "**Notes**",
    },
    {
      id: "board",
      name: t("Task board", "任务看板"),
      projectType: "kanban",
      version: "1.1.0",
      description: "",
      images: [],
    },
    checklist,
  ];
  return { items };
}

import assert from "node:assert/strict";

export async function checkStoreExperience({ page, t, hasAccountService }) {
  const tab = page.locator("#lp-tab-store"),
    home = page.locator(".studio-launchpad");
  const title = t('SteamHarness Store', 'SteamHarness 商店');
  if (hasAccountService) await page.evaluate(() => { window.storeFailure = true; });
  await tab.click();
  assert.equal(await tab.getAttribute('aria-current'), 'page');
  const panel = home.locator('#lp-page-store');
  if (!hasAccountService) {
    await panel.getByRole('heading', { name: t('Built-in catalog', '内置目录') }).waitFor();
    const first = panel.locator('.lp-store-grid .lp-library-card').first();
    await first.waitFor();
    await page.evaluate(() => { window.pauseCatalog = true; });
    await panel.locator('.lp-filter-btn[data-id="bot"]').click();
    await panel.locator('.studio-loading').getByText(t('Loading catalog…', '正在读取目录…')).waitFor();
    assert.equal(await panel.getByRole('status').filter({hasText:t('Loading catalog…', '正在读取目录…')}).count(), 1);
    assert.ok(await first.isHidden(), 'a new filter never shows stale results');
    await page.waitForFunction(() => !!window.resumeCatalog);
    await page.evaluate(() => { window.pauseCatalog = false; window.resumeCatalog(); });
    await panel.locator('.studio-loading').waitFor({state:'hidden'});
    await panel.locator('.lp-filter-btn[data-id=""]').click();
    await first.click();
    await panel.getByRole('button', { name: t('Create from example', '从示例创建') }).waitFor();
    await page.locator('.lp-location .lp-path-current').getByText(t('Project details', '项目详情')).waitFor();
    assert.equal(await panel.locator('.lp-listing-trail').count(), 0);
    await page.locator('.lp-titlebar .lp-back-home').click();
    await first.waitFor();
    assert.ok(await first.evaluate(card => card === document.activeElement));
    assert.equal(await page.locator(`iframe[title="${title}"]`).count(), 0);
    return;
  }
  const retry = panel.getByRole('button', { name: t('Retry', '重试') });
  await retry.waitFor();
  await panel.getByRole('button', { name: t('Open Store in Browser', '在浏览器打开商店') }).click();
  assert.deepEqual(await page.evaluate(() => window.actions.at(-1)), ['studio.openStoreInBrowser']);
  await page.evaluate(() => { window.storeFailure = false; window.pauseStoreReady = true; });
  await retry.click();
  const selector = `iframe[title="${title}"]`;
  const frame = page.frameLocator(selector);
  await panel.locator('.studio-loading').getByText(t('Loading Store…', '正在加载商店…')).waitFor();
  assert.deepEqual(await page.locator(selector).evaluate(iframe => ({
    inert: iframe.parentElement.inert,
    opacity: getComputedStyle(iframe.parentElement).opacity,
  })), { inert: true, opacity: '0' });
  await frame.locator('body').evaluate(() => window.parent.postMessage({ fixtureHost: { type: 'store-ready' } }, '*'));
  await frame.getByRole('heading', { name: title }).waitFor();
  assert.equal(await panel.getByRole('heading', { name: t('Built-in catalog', '内置目录') }).count(), 0);
  const search = frame.getByRole('textbox', { name: t('Search projects', '搜索项目') });
  await search.click({ timeout: 4500 });
  assert.equal(await search.evaluate(input => input.ownerDocument.activeElement === input), true);
  await search.fill('retained search');
  await frame.locator('body').evaluate(() => {
    window.addEventListener('message', ({data}) => {
      if (data.type==='store-back') window.parent.postMessage({fixtureHost:{type:'store-navigation',page:'catalog'}},'*');
    });
    window.parent.postMessage({fixtureHost:{type:'store-navigation',page:'extension'}},'*');
  });
  await page.locator('.lp-path-current').filter({hasText:t('Extension details','插件详情')}).waitFor();
  await page.locator('.lp-back-home').click();
  await page.locator('.lp-path-current').waitFor({state:'detached'});
  assert.ok(await panel.isVisible());
  await page.locator('#lp-tab-library').click();
  await page.locator(selector).waitFor({ state: 'hidden' });
  await tab.click();
  assert.equal(await search.inputValue(), 'retained search');
  assert.equal(await page.evaluate(() => window.actions.some(([name]) => name === 'studio.getLocalCatalog')), false);
}
