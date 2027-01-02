import assert from 'node:assert/strict';
import { checkProfileSections } from './launchpad-profile-ui.mjs';
import { checkStoreExperience } from './launchpad-store-ui.mjs';
import { checkLaunchpadContrast } from './launchpad-contrast-ui.mjs';
import { checkLaunchpadBackButton } from './launchpad-back-button-ui.mjs';

export const primaryFolderBotName = 'Folder Bot 1 · Standard agent development';

async function checkProjectActions(detail, t, hasAccountService, mode, hasChat = true, hasProjectRuns = false, hasKanban = false) {
  const header = detail.locator('.lp-detail-actions');
  const primary = mode === 'open' ? t('Switch to window', '切换到项目窗口') : t(`Run project (${mode})`, `运行项目（${mode}）`);
  const open = t('Open in Workbench', '在工作台中打开');
  await header.getByRole('button', { name: primary, exact: true }).waitFor();
  assert.deepEqual(await header.locator(':scope > button').allTextContents(), [...(hasChat || hasProjectRuns || hasKanban ? [open] : []), primary, '']);
  const workbenchButtons = detail.locator('.lp-detail-entries li button[data-key^="workbench:"]');
  const expected = [hasChat, hasProjectRuns, hasKanban].filter(Boolean).map(() => t('Add to Workbench', '加入工作台'));
  assert.deepEqual(await workbenchButtons.allTextContents(), expected);
  assert.equal(await detail.locator('.lp-detail-secondary [data-detail-action="create-folder-bot"]').count(), 0);
  assert.equal(await detail.locator('.lp-folder-bot-hint').count(), 0);
  assert.equal(await detail.getByRole('region', { name: t('Bot instances', 'Bot 分身'), exact: true }).count(), 0);
}

async function checkDetailActionLayout(page, detail, screenshot) {
  const viewport = page.viewportSize();
  try {
    for (const width of [1440, 360]) {
      await page.setViewportSize({ ...viewport, width });
      const layout = await detail.evaluate(article => {
        const frame = article.parentElement.getBoundingClientRect(), content = article.getBoundingClientRect();
        const headerActions = [...article.querySelectorAll('.lp-detail-actions > button')];
        const actions = headerActions.map(button => button.getBoundingClientRect());
        const controls = [...headerActions, ...article.querySelectorAll('.lp-detail-secondary button, .lp-detail-entries button')].map(button => button.getBoundingClientRect());
        const mark = article.querySelector('.lp-detail-mark').getBoundingClientRect();
        const identity = article.querySelector('.lp-detail-identity').getBoundingClientRect();
        const isSingleLine = heading => {
          const style = getComputedStyle(heading);
          return heading.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) <= Math.ceil(parseFloat(style.lineHeight));
        };
        return {
          gutters: [content.left - frame.left, frame.right - content.right],
          titleFits: article.querySelector('h1').scrollWidth <= article.querySelector('h1').clientWidth,
          oneLineGroupLabels: [...article.querySelectorAll('.lp-detail-action-group:not([hidden]) > h2')].every(isSingleLine),
          equalActionHeights: actions.every(rect => rect.height === actions.at(-1).width),
          sameRow: actions.every(rect => rect.top === actions[0].top),
          actionsBelowTitle: actions.every(rect => rect.top >= Math.max(mark.bottom, identity.bottom)),
          fit: controls.every(rect => rect.left >= content.left - 1 && rect.right <= content.right + 1),
          headingPaired: mark.right <= identity.left && mark.bottom > identity.top && identity.bottom > mark.top,
        };
      });
      const [left, right] = layout.gutters;
      assert.ok(left >= -1 && right >= -1 && Math.abs(left - right) <= 1, `Details must be centered at ${width}px: ${left}, ${right}`);
      assert.ok(layout.fit && layout.headingPaired && layout.equalActionHeights && layout.oneLineGroupLabels, `Actions and title must fit at ${width}px: ${JSON.stringify(layout)}`);
      if (width === 1440) {
        assert.ok(left > 0 && layout.sameRow && layout.titleFits, `Wide details must fit the heading and keep header actions in a single row: ${JSON.stringify(layout)}`);
      } else {
        assert.ok(layout.actionsBelowTitle, 'Narrow details must wrap the action group below the title and icon');
      }
      await screenshot?.(width);
    }
  } finally {
    await page.setViewportSize(viewport);
  }
}

export async function checkFolderBotStartup({ page, hasAccountService }) {
  const library = page.locator('#lp-page-library');
  const index = library.locator('.lp-index');
  await library.locator('.lp-library-name .lp-tool').click();
  const ordinary = index.getByRole('button', { name: '035a4096-66aa-496b-8ebc-f94288f3bc76.code-workspace', exact: true });
  await index.getByRole('button', { name: 'Project 2', exact: true }).waitFor();
  await ordinary.waitFor();
  if (hasAccountService) {
    await page.waitForFunction(() => typeof window.resumeFolderBotStartup === 'function');
    const ids = library.getByText(/b488125a-b8f6-478c-9cbd-c0f37d26a549|56941969-b1e9-4858-986a-ccccccecc7bc/);
    assert.equal(await ids.count(), 0, 'native history and the running window must not flash a generated workspace ID');
    await page.evaluate(() => { window.holdFolderBotStartup = false; window.resumeFolderBotStartup(); });
    const branch = index.locator('.lp-index-branch').filter({ has: page.getByRole('button', { name: 'Project 2', exact: true }) });
    const bot = branch.locator('.lp-index-children').getByRole('button', { name: 'Project 2 · Local assistant', exact: true });
    const toggle = branch.locator('.lp-index-toggle');
    await toggle.click();
    await bot.waitFor();
    assert.ok(await bot.locator(':scope > img').evaluate(img=>img.complete && img.naturalWidth>0));
    assert.equal(await bot.locator('.lp-project-name').textContent(), 'Local assistant');
    assert.ok(await bot.locator('.lp-purpose').isVisible());
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.ok(await bot.isHidden());
    assert.equal(await branch.locator(':scope > .lp-index-pin').count(), 0);
    await toggle.click();
    await bot.waitFor();
    assert.equal(await ids.count(), 0, 'removed instances must not return as native history entries');
  } else {
    assert.equal(await page.evaluate(() => window.actions.some(([id]) => id === 'studio.listLibraryExtraProjects')), false);
  }
  await page.evaluate(() => window.clearFolderBotStartup());
  await ordinary.waitFor({ state: 'detached' });
  await index.getByRole('button', { name: 'Project 2 · Local assistant', exact: true }).waitFor({ state: 'detached' });
}

export async function browseImportedFolder(page, language, hasAccountService, name) {
  const dialog = page.locator('.lp-dialog[open]');
  if (hasAccountService) {
    const zh = language === 'zh-cn';
    await dialog.getByRole('heading', { name: zh ? `要用 Bot 打开「${name}」吗？` : `Open “${name}” with a Bot?`, exact: true }).waitFor();
    await dialog.getByRole('button', { name: zh ? '直接浏览' : 'Browse folder', exact: true }).click();
  }
  assert.equal(await dialog.count(), 0);
}

export async function checkFolderBotBranches({ page, language, hasAccountService, screenshot }) {
  const t = (en, zh) => language === 'zh-cn' ? zh : en;
  const home = page.locator('.studio-launchpad'), library = home.locator('#lp-page-library');
  const index = library.locator('.lp-index'), row = name => index.getByRole('button', { name, exact: true });
  const detail = library.locator('.lp-project-details');
  const action = name => detail.getByRole('button', { name, exact: true });
  const botName = number => number === 1 ? primaryFolderBotName : `Folder Bot ${number}`;
  const botGroup = detail.getByRole('region', { name: t('Bot instances', 'Bot 分身'), exact: true });
  const imGroup = detail.getByRole('region', { name: t('IM integration', 'IM 集成'), exact: true });
  const withBot = detail.locator('.lp-detail-secondary').getByRole('button', { name: t('Open with Bot…', '用 Bot 打开…'), exact: true });
  const libraryTab = home.locator('#lp-tab-library');
  const showIndex = async () => {
    if (!await index.isVisible()) await page.locator('.lp-library-name .lp-tool, .lp-index-host .lp-tool').click();
  };
  const choose = (en, zh) => page.getByRole('menuitem', { name: t(en, zh), exact: true }).click({ delay: 150 });
  await showIndex(); await row('Project 8').click();
  await detail.getByText(t('Development source', '开发源码'), { exact: true }).waitFor();
  await checkProjectActions(detail, t, hasAccountService, 'open', true, true);
  await checkDetailActionLayout(page, detail);
  await showIndex(); await row('Project 5').click();
  const hint = detail.getByRole('note');
  if (!hasAccountService) {
    assert.equal(await hint.count(), 0);
    assert.equal(await botGroup.count(), 0);
    assert.equal(await imGroup.count(), 0);
    assert.equal(await index.locator('.lp-index-toggle').count(), 0);
    await libraryTab.click();
    return;
  }

  // Local creation does not require IM sign-in or an eligible Bot entry in the target project.
  await page.evaluate(() => { window.guest = true; window.signOut(); });
  await withBot.waitFor();
  await hint.getByText(t('Try opening this folder with a Bot', '推荐用 Bot 打开此文件夹'), { exact: true }).waitFor();
  assert.equal(await detail.locator('.lp-detail-head + .lp-folder-bot-hint').count(), 1);
  const storeLink = hint.getByRole('link', { name: t('Browse the Store', '去商店找找'), exact: true });
  const viewport = page.viewportSize();
  await screenshot('folder-bot-hint');
  await page.setViewportSize({ ...viewport, width: 360 });
  assert.ok(await hint.evaluate(node => node.scrollWidth <= node.clientWidth && node.getBoundingClientRect().right <= innerWidth));
  assert.ok(await storeLink.evaluate(link => link.getBoundingClientRect().height <= Math.ceil(parseFloat(getComputedStyle(link).lineHeight))));
  await screenshot('folder-bot-hint-narrow');
  const url = page.url();
  if (language === 'zh-cn') await storeLink.click();
  else await storeLink.press('Enter');
  assert.equal(await home.locator('#lp-tab-store').getAttribute('aria-current'), 'page');
  assert.ok(await page.evaluate(() => document.activeElement.matches('.lp-window-controls .lp-tool')));
  assert.equal(page.url(), url);
  await page.setViewportSize(viewport);
  await libraryTab.click();
  for (const name of ['Project 6', 'folder.code-workspace', 'Project 8']) {
    await showIndex(); await row(name).click();
    await checkProjectActions(detail, t, hasAccountService, name === 'folder.code-workspace' ? 'IDE' : 'open', name !== 'folder.code-workspace', name === 'Project 8', name === 'folder.code-workspace');
    assert.equal(await withBot.count(), 0);
  }
  assert.equal(await imGroup.count(), 0, 'IM actions require a signed-in account but local Bot actions do not');
  const workspace = number => `/profile/Folder Bot ${number}.code-workspace`;
  const create = async (parent, number) => {
    await showIndex(); await row(parent).click();
    if (await library.locator('.lp-group').count()) {
      await library.locator('.lp-group .lp-library-card').getByText(parent, { exact: true }).first().click();
    }
    const before = await page.evaluate(() => window.openRequests.length);
    await detail.locator('.lp-detail-actions .lp-primary').click();
    const openBot = home.locator('.lp-open-folder-bot');
    await openBot.waitFor();
    assert.ok((await openBot.getAttribute('title')).includes(t('Recommended','推荐')));
    const glyph = openBot.locator('.codicon-steamharness-bot');
    assert.equal(await glyph.getAttribute('aria-hidden'), 'true');
    assert.match(decodeURIComponent(await glyph.evaluate(node => getComputedStyle(node, '::before').maskImage)), /M12 8V4H8/u);
    const viewport = page.viewportSize();
    if (number === 1) {
      await screenshot('folder-workbench');
      await page.setViewportSize({ ...viewport, width: 1044 });
      assert.ok(await home.locator('.lp-titlebar .lp-wordmark').isHidden());
      assert.ok(await openBot.locator('span:last-child').isHidden());
      assert.equal(await openBot.getAttribute('aria-label'), t('Open folder with Bot', '用 Bot 打开文件夹'));
      assert.ok(await glyph.isVisible());
    }
    await openBot.click();
    if (number === 2) await page.getByText(t('New instance or another Bot…','新建分身或选择其他 Bot…'), { exact: true }).click();
    await home.locator('.lp-current-project', { hasText: botName(number) }).waitFor();
    if (number === 1) await page.setViewportSize(viewport);
    const rows=home.locator('.lp-chat-tree .lp-index-projects > .lp-index-list > .lp-index-line');
    await rows.locator('.lp-index-row[data-kind=folder]').filter({hasText:parent}).waitFor();
    for(let i=1;i<=number;i++) {
      const bot=rows.locator('.lp-index-row[data-kind=bot]').filter({hasText:botName(i)});
      await bot.locator(':scope > .codicon-folder + img').waitFor();
      assert.equal(await bot.count(),1);
    }
    if (number === 2) await screenshot('folder-workbench-two-bots');
    assert.ok(await openBot.isVisible());
    if (number === 2) {
      await openBot.click();
      await page.getByRole('option').filter({ hasText: botName(1) }).click();
      await home.locator('.lp-current-project',{hasText:botName(1)}).waitFor();
    }
    assert.equal(await page.evaluate(() => window.openRequests.length), before);
    await libraryTab.click();
    await showIndex();
    await row(parent).click();
    await showIndex();
    const instance = row(botName(number));
    await instance.waitFor();
    assert.equal(await instance.locator('xpath=ancestor::*[@role="group"][1]').getAttribute('aria-labelledby'), await row(parent).getAttribute('id'));
    assert.ok((await instance.boundingBox()).x > (await row(parent).boundingBox()).x);
    await instance.click();
    await showIndex();
  };
  page.setDefaultTimeout(6000);
  await create('Project 2', 1);
  await create('Project 2', 2);
  const branch = index.locator('.lp-index-branch').filter({ has: page.getByRole('button', { name: 'Project 2', exact: true }) });
  const toggle = branch.locator('.lp-index-toggle');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  const opens = () => page.evaluate(() => window.actions.filter(([id]) => id === 'open' || id === 'focus').length);
  const before = await opens();
  await toggle.press('Enter');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await row(botName(1)).count(), 0);
  assert.equal(await opens(), before);
  assert.ok(await detail.isVisible(), 'the arrow leaves the current details in place');
  await showIndex(); await row('Project 2').click();
  await library.locator('.lp-group').getByRole('heading', { name: 'Project 2', exact: true }).waitFor();
  assert.deepEqual(await library.locator('.lp-group .lp-library-card .lp-project-name').allTextContents(), ['Project 2', botName(1), botName(2)]);
  await screenshot('project-group');
  await library.locator('.lp-group .lp-library-card').first().click();
  await detail.waitFor();
  assert.equal(await page.locator('.lp-titlebar .lp-path-group').innerText(), 'Project 2');
  assert.equal(await library.locator('.lp-library-title:visible,.lp-group-back,.lp-back-library').count(),0);
  await page.locator('.lp-titlebar .lp-back-home').click();
  await library.locator('.lp-group').waitFor();
  assert.ok(await library.locator('.lp-group .lp-library-card').first().evaluate(card=>card===document.activeElement));
  await showIndex();
  await toggle.click();

  await create('Project 5', 3);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false', 'unrelated updates preserve the collapsed branch');
  await libraryTab.click();
  const find = library.locator('.lp-query');
  await find.fill('Folder Bot 1');
  await showIndex();
  assert.equal(await branch.locator('.lp-index-children .lp-index-row').count(), 1);
  assert.ok(await row(botName(1)).isVisible());
  await find.fill('');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false', 'clearing the query restores the previous collapse state');
  await toggle.click();
  await showIndex(); await row(botName(1)).click();
  assert.equal(await withBot.count(), 0);
  const focused = await opens();
  await action(t('Open Bot workspace', '打开 Bot 工作区')).click();
  await page.waitForFunction(count => window.actions.filter(([id]) => id === 'open' || id === 'focus').length === count + 1, focused);
  assert.deepEqual(await page.evaluate(() => window.openRequests.flatMap(req => req.openables.filter(item => item.path.startsWith('/profile/Folder Bot ')))),
    [{ kind: 'workspaceUri', path: workspace(1) }]);

  await libraryTab.click();
  const filter = (en, zh) => library.getByRole('button', { name: t(en, zh), exact: true });
  await filter('Plain folders', '普通文件夹').click(); await showIndex();
  assert.ok(await row('Project 2').isVisible());
  assert.equal(await row(botName(1)).count(), 0);
  assert.equal(await row('Folder Bot 3').count(), 0);
  await page.keyboard.press('Escape');
  assert.ok(await library.locator('.lp-library-name .lp-tool').evaluate(el=>el===document.activeElement));
  await filter('All types', '全部类型').click();
  await filter('Source', '源码').click(); await showIndex();
  assert.ok(await row('Project 8').isVisible());
  assert.equal(await row('Folder Bot 3').count(), 0);
  assert.equal(await row(botName(1)).count(), 0);
  await page.keyboard.press('Escape');
  await library.locator('.lp-quick-filter').click();
  await page.getByRole('menuitemcheckbox', { name: t('Bot instances', 'Bot 分身') }).click({ delay: 150 });
  // Chromium posts the workbench menu action after mouseup.
  await library.locator('[data-id="instances"][aria-pressed="true"]').waitFor();
  assert.equal(await index.locator('.lp-instance-context').count(), 3);
  await find.fill('Project 2');
  assert.deepEqual(await index.locator('.lp-instance-context small').allTextContents(), ['Project 2', 'Project 2']);
  await find.fill('');
  await screenshot('bot-instances');
  await filter('Bot instances', 'Bot 分身').click();

  await page.evaluate(name => {
    window.updateAccount({ status: 'authenticated', hasAccount: true, scopeKey: 'a'.repeat(64) });
    window.setLibraryCategory([name]);
  }, botName(1));
  await filter('Linked projects', '已关联项目').click();
  await library.locator('.lp-product .lp-library-card').getByText(botName(1), { exact: true }).waitFor();
  assert.deepEqual(await index.locator('.lp-project-name').allTextContents(), ['Project 2', botName(1)]);
  assert.equal(await library.locator('.lp-product .lp-library-card').count(), 1, 'the parent is context, not itself linked');
  await filter('Reset filters and search', '重置筛选和搜索').click();
  await showIndex();
  if (await row(botName(2)).isHidden()) await toggle.click();

  await showIndex(); await row(botName(2)).click();
  await imGroup.getByRole('button', { name: t('Add to IM contacts', '添加到 IM 通讯录'), exact: true }).waitFor();

  await showIndex(); await row(botName(1)).click();
  const review = imGroup.getByRole('button', { name: t('Review IM permissions…', '确认 IM 权限…'), exact: true });
  await review.waitFor();
  assert.deepEqual(await imGroup.getByRole('button').allTextContents(), [
    t('Open Bot chat', '打开 Bot 对话'), t('Review IM permissions…', '确认 IM 权限…'), t('Unlink from IM…', '解除 IM 绑定…'),
  ]);
  assert.equal(await botGroup.count(), 0, 'an existing instance has an IM section but no create-Bot section');
  assert.deepEqual(await detail.locator('.lp-detail-actions > button').allTextContents(), [t('Open in Workbench','在工作台中打开'), t('Switch to window', '切换到项目窗口'), '', '']);
  await detail.locator('.lp-detail-actions').getByRole('button', { name: t('Remove from Workbench','从工作台移除'), exact: true }).waitFor();
  await detail.locator('.lp-detail-entries li').getByRole('button', { name: t('Open chat', '打开对话') }).waitFor();
  await checkDetailActionLayout(page, detail, width => screenshot(`folder-bot-details-${width}`));
  await review.click();
  await page.waitForFunction(() => window.actions.some(([id, uri, action]) => id === 'studio.runLibraryProjectAction' && uri.endsWith('/Folder%20Bot%201.code-workspace') && action === 'review-folder-permission'));

  await showIndex(); await row('Project 2').click({ button: 'right' });
  await choose('Remove from history…', '移除打开记录…');
  await page.locator('.lp-dialog').getByRole('button', { name: t('Remove record', '移除记录'), exact: true }).click();
  await showIndex();
  await row('Project 2').waitFor({ state: 'detached' });
  for (const number of [1, 2]) await index.locator('.lp-index-projects .lp-index-list > .lp-index-line > .lp-index-row').getByText(botName(number), { exact: true }).waitFor();
  if (await row(botName(3)).isHidden()) await row('Project 5').click();
  for (const number of [1, 2, 3]) {
    await showIndex(); await row(botName(number)).click({ button: 'right' });
    await choose('Remove folder Bot…', '移除分身…');
    await showIndex();
    await row(botName(number)).waitFor({ state: 'detached' });
  }
  assert.equal(await index.locator('.lp-index-toggle').count(), 0);
  await libraryTab.click();
}

export async function checkLaunchpadSearch({ page, language, hasAccountService, screenshot }) {
  const t = (en, cn) => language === 'zh-cn' ? cn : en;
  const home = page.locator('.studio-launchpad'), quick = page.locator('.monaco-workbench > .quick-input-widget');
  const center = home.getByRole('button', { name: t('Search projects, history and commands', '搜索项目、历史记录和命令'), exact: true });
  const query = quick.locator('.quick-input-box input');
  const labels = quick.getByRole('option').locator('.label-name');
  const openCount = () => page.evaluate(() => window.openRequests.length);
  const previousOpens = await openCount();
  await home.press('F1'); await quick.getByRole('listbox').waitFor();
  assert.deepEqual(await labels.allTextContents(), [
    t('Open folder…', '打开文件夹…'), t('Open workspace…', '打开工作区…'), t('Add to Workbench', '加入工作台'),
    ...(hasAccountService ? [t('View recent chats', '查看最近会话')] : []), t('Search projects', '搜索项目'),
  ]);
  await page.keyboard.press('Escape');
  await center.click(); await query.waitFor();
  await quick.getByText(t('Recently opened projects', '最近打开的项目'), { exact: true }).waitFor();
  assert.equal(await home.locator('dialog[open]').count(), 0, 'header search belongs to the native workbench widget');
  assert.ok(await quick.getByRole('option').first().evaluate(row => row.classList.contains('focused')));
  const columns = await labels.evaluateAll(nodes => nodes.map(label => label.getBoundingClientRect().left));
  assert.ok(columns.length > 1 && columns.every(left => left === columns[0]), 'commands and projects align on the same native label column');
  for (const name of ['Project 8', 'Project 6']) {
    const avatar = home.locator('.lp-library-index .lp-index-row').filter({ hasText: name }).locator('img');
    const icon = quick.getByRole('option', { name: new RegExp(name) }).locator('.quick-input-list-icon');
    const match = await icon.evaluate(async (element, source) => {
      const imageUrl = getComputedStyle(element).backgroundImage.slice(5, -2).replaceAll('\\"', '"');
      const pixels = async url => {
        const image = new Image(); image.src = url; await image.decode();
        const canvas = document.createElement('canvas'); canvas.width = canvas.height = 24;
        const context = canvas.getContext('2d'); context.drawImage(image, 0, 0, 24, 24);
        return context.getImageData(0, 0, 24, 24).data;
      };
      const [actual, expected] = await Promise.all([pixels(imageUrl), pixels(source)]);
      return actual.every((value, index) => value === expected[index]);
    }, await avatar.getAttribute('src'));
    assert.ok(match, `${name} uses the same custom or default color avatar as the project library`);
  }
  assert.equal(await quick.getByRole('option', { name: /Project 2/ }).locator('.quick-input-list-icon.codicon-folder').count(), 1);
  await screenshot('command-center');
  assert.equal(await center.getAttribute('aria-expanded'), 'true');
  await quick.getByText(t('Show and Run Commands', '显示并运行命令'), { exact: true }).click();
  assert.equal(await query.inputValue(), '>');
  await screenshot('command-center-commands');
  await quick.getByText(t('Search projects', '搜索项目'), { exact: true }).click();
  assert.equal(await query.inputValue(), '');
  await page.keyboard.press('Escape');
  assert.deepEqual(await center.evaluate(el => [el.getAttribute('aria-expanded'), el === document.activeElement]), ['false', true]);
  await center.click();
  const nativePath = value => page.evaluate(value => window.nativeProjectPath(value), value);
  const projectPath = await nativePath('/projects/Project 8');
  await query.fill(projectPath);
  const result = quick.getByRole('option', { name: /Project 8/ });
  await result.getByText(projectPath, { exact: true }).waitFor();
  assert.equal(await quick.getByRole('option').count(), 1, 'the native filter matches the path shown as a description');
  await result.click();
  await home.getByRole('heading', { name: 'Project 8', exact: true }).waitFor();
  assert.equal(await openCount(), previousOpens, 'a picker result shows details without opening or focusing a project window');
  await page.keyboard.press('Control+Shift+p');
  assert.equal(await query.getAttribute('aria-label'), t('Find a command', '查找命令'));
  await query.fill('> ' + t('Open workspace', '打开工作区'));
  await quick.getByRole('option', { name: t('Open workspace…', '打开工作区…'), exact: true }).waitFor();
  assert.equal(await quick.getByRole('option').count(), 1);
  await page.keyboard.press('Enter');
  await quick.waitFor({ state: 'hidden' });
  assert.deepEqual(await page.evaluate(() => window.actions.at(-1)), ['pickWorkspace', true]);
  await page.keyboard.press('Control+p'); await query.fill('>');
  await page.keyboard.press('Control+p'); assert.equal(await query.inputValue(), '');
  await query.fill('Project 6'); await page.keyboard.press('Enter');
  await home.getByRole('heading', { name: 'Project 6', exact: true }).waitFor();
  assert.equal(await openCount(), previousOpens);
  const originalSize = page.viewportSize();
  await page.setViewportSize({ width: 420, height: originalSize.height });
  await home.locator('.lp-sidebar').waitFor({state:'hidden'});
  await home.locator('.lp-window-controls .lp-tool').click();
  await center.click(); await query.waitFor();
  const { x, width } = await quick.boundingBox();
  assert.ok(x >= 0 && x + width <= 420, 'the native picker stays within the compact window');
  await query.fill('no-matching-project');
  assert.equal(await quick.getByRole('option').count(), 0);
  await page.keyboard.press('Escape');
  await page.setViewportSize(originalSize);
  await home.locator('#lp-tab-workbench').click();
  const add = home.locator('.lp-sidebar .lp-chat-actions .lp-chat-add');
  const prompt = t('Add a project or folder by name or path', '按名称或路径添加项目或文件夹');
  await add.click();
  await home.locator('.lp-dialog .lp-import-library').click();
  await query.waitFor();
  assert.equal(await query.getAttribute('aria-label'), prompt);
  assert.equal(await home.locator('dialog[open]').count(), 0);
  assert.equal(await center.getAttribute('aria-expanded'), 'true');
  await query.fill(projectPath);
  await quick.getByRole('option', {name:/Main workflow/}).waitFor();
  await quick.getByRole('option', {name:/Chat/}).waitFor();
  assert.equal(await quick.getByRole('option').count(), 2);
  await screenshot('command-center-add-to-workbench');
  await query.fill(await nativePath('/projects/Project 4'));
  await quick.getByRole('option',{name:/Release board/}).waitFor();
  await query.fill(await nativePath('/projects/Project 5'));
  await quick.getByRole('option',{name:/Project 5/}).waitFor();
  await page.keyboard.press('Escape');
  await quick.waitFor({state:'hidden'});
  assert.equal(await add.getAttribute('aria-expanded'), 'false');
  await home.press('F1');
  await quick.getByRole('option', {name:t('Add to Workbench','加入工作台'),exact:true}).click();
  await query.waitFor();
  assert.equal(await query.getAttribute('aria-label'), prompt);
  await page.keyboard.press('Escape');
  assert.equal(await openCount(),previousOpens);
  await home.locator('#lp-tab-library').click();
}

export async function checkLaunchpadResources({ page, language, hasAccountService }) {
  const zh = language === 'zh-cn';
  const sidebar = page.locator('.lp-sidebar');
  const initial = page.viewportSize();
  const toggle = page.locator('.lp-window-controls .lp-tool');
  assert.equal(await sidebar.locator('.lp-resources').count(), 0);
  assert.equal((await sidebar.boundingBox()).width, 296);
  await sidebar.locator('[role=separator]').press('ArrowRight');
  assert.equal((await sidebar.boundingBox()).width, 308);
  await page.evaluate(() => { window.pauseSettings = true; });
  await sidebar.locator('.lp-account').click();
  const loading = page.locator('.studio-launchpad-settings .studio-loading');
  await loading.getByText(zh ? '正在打开设置…' : 'Opening settings…').waitFor();
  assert.ok(await page.locator('.studio-launchpad-app-close').isEnabled());
  await page.waitForFunction(() => !!window.resumeSettings);
  if (zh && process.env.STUDIO_SETTINGS_LOADING_SCREENSHOT) {
    await page.screenshot({path:process.env.STUDIO_SETTINGS_LOADING_SCREENSHOT});
    await page.setViewportSize({width:375,height:600});
    await page.screenshot({path:process.env.STUDIO_SETTINGS_LOADING_SCREENSHOT.replace(/\.png$/, '-compact.png')});
    await page.setViewportSize(initial);
  }
  await page.evaluate(() => { window.pauseSettings = false; window.resumeSettings(); });
  await loading.waitFor({state:'detached'});
  const settings = page.frameLocator('.studio-launchpad-settings iframe, .webview-overlay-content iframe').first();
  await settings.locator('[data-section=about]').click();
  const links = settings.locator('.settings-resources');
  await links.waitFor();
  assert.deepEqual(await links.locator('button').allTextContents(), [zh ? '文档' : 'Documentation', 'GitHub', ...(hasAccountService ? [zh ? 'Web 控制台' : 'Web console'] : [])]);
  const settingsSidebar = settings.locator('.settings-sidebar');
  const bounds = await settingsSidebar.boundingBox();
  assert.equal(bounds.width, 308);
  assert.equal(bounds.x, 0, 'Settings sidebar starts at the left window edge');
  await settings.locator('[data-section=general]').click();
  const back = page.locator('.studio-launchpad-app-close');
  assert.equal((await back.boundingBox()).x, 76 + 12);
  await page.evaluate(() => window.setWorkbenchFullscreen(true));
  assert.equal((await back.boundingBox()).x, 12, 'Back to Launchpad ignores a stale control width in fullscreen');
  await page.evaluate(() => window.setWorkbenchFullscreen(false));
  assert.equal((await back.boundingBox()).x, 76 + 12);
  if (process.env.STUDIO_SETTINGS_EDGE_SCREENSHOT) {
    await page.screenshot({path:process.env.STUDIO_SETTINGS_EDGE_SCREENSHOT.replace('.png', `-${language}.png`)});
  }
  await page.setViewportSize({width:375,height:700});
  const compact = await settingsSidebar.boundingBox();
  assert.equal(compact.x, 0);
  assert.equal(compact.width, 375, 'Compact navigation fills the window');
  if (process.env.STUDIO_SETTINGS_EDGE_SCREENSHOT) {
    await page.screenshot({path:process.env.STUDIO_SETTINGS_EDGE_SCREENSHOT.replace('.png', `-${language}-compact.png`)});
  }
  await page.setViewportSize(initial);
  await back.click();
  await sidebar.locator('[role=separator]').press('ArrowLeft');
  await toggle.click();
  await sidebar.waitFor({state:'hidden'});
  await toggle.click();
  await page.setViewportSize({width:360,height:660});
  await sidebar.waitFor({state:'hidden'});
  await toggle.click();
  assert.ok(await sidebar.isVisible());
  await page.keyboard.press('Escape');
  await sidebar.waitFor({state:'hidden'});
  await page.setViewportSize(initial);
  await sidebar.waitFor();
}

export async function checkDownloads(page, t, screenshot) {
  const library = page.locator('#lp-page-library'), tab = page.locator('#lp-tab-downloads');
  const downloads = page.locator('#lp-page-downloads'), count = page.locator('button.lp-tab-status[aria-controls="lp-page-downloads"]');
  const countLabel = value => t(value === 1 ? '1 download' : `${value} downloads`, `${value} 个下载任务`);
  const updates = page.locator('button.lp-tab-status[aria-controls="lp-page-library"]');
  const libraryTab = page.locator('#lp-tab-library');
  const scope = 'a'.repeat(64);
  const transfer = (id, stage, fields = {}, reveal = false) => page.evaluate(([progress, reveal]) => window.projectTransfer(progress, reveal),
    [{ id, scope, stage, kind: 'install', title: 'Notes', version: '1.0.1', received: 40, total: 120, controllable: true, ...fields }, reveal]);
  await page.locator('#lp-tab-library').press('ArrowDown');
  await downloads.getByText(t('No downloads yet', '暂无下载任务')).waitFor();
  const history = downloads.getByRole('button', { name: t('Download history', '历史下载'), exact: true });
  const active = downloads.getByRole('button', { name: t('In progress', '进行中'), exact: true });
  const records = downloads.locator('#lp-downloads-history .lp-transfer:visible');
  await history.click();
  await downloads.getByText(t('No download history yet', '暂无历史下载')).waitFor();
  await active.click();
  await tab.press('ArrowUp');
  const search = library.getByRole('searchbox');
  await search.fill('Project 8');
  assert.equal(await transfer('other', 'downloading', { scope: 'other' }, true), false);
  assert.ok(await library.isVisible());
  assert.ok(await count.isHidden());
  await transfer('new', 'downloading', {}, true);
  assert.ok(await downloads.isVisible());
  assert.equal(await count.innerText(), countLabel(1));
  assert.equal(await tab.getAttribute('aria-label'), t('Downloads', '下载管理'));
  assert.equal(await tab.locator('button').count(), 0);
  assert.equal(await library.locator('.lp-transfer').count(), 0);
  assert.equal(await downloads.locator('progress').getAttribute('aria-valuetext'), t('Downloading 33%', '下载中 33%'));
  await page.locator('#lp-tab-library').click();
  assert.equal(await search.inputValue(), 'Project 8');
  const update = { kind: 'update', title: 'Long project name '.repeat(8) };
  await transfer('update', 'downloading', update);
  await transfer('update', 'ready', update);
  assert.equal(await count.innerText(), countLabel(2));
  assert.ok(await library.isVisible(), 'background updates never take over the active page');
  await count.click();
  await downloads.waitFor();
  await page.evaluate(() => window.setLibraryUpdate(true));
  await updates.waitFor();
  assert.equal(await updates.innerText(), t('1 project update', '1 个项目需要更新'));
  const updateFilter = library.locator('[data-id="updates"]');
  assert.equal(await libraryTab.getAttribute('aria-label'), t('Library', '仓库'));
  assert.equal(await libraryTab.locator('button').count(), 0);
  await libraryTab.focus();
  await page.keyboard.press('Tab');
  assert.ok(await updates.evaluate(button => button === document.activeElement));
  await page.keyboard.press('Enter');
  await updateFilter.locator('.lp-filter-count').waitFor({ state: 'visible' });
  assert.equal(await updateFilter.locator('.lp-filter-count').innerText(), '1');
  assert.equal(await updateFilter.getAttribute('aria-label'), t('Updates, 1 project', '有更新，1 个项目'));
  assert.equal(await search.inputValue(), '');
  assert.equal(await library.locator('[data-id="updates"]').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(await library.locator('.lp-library-card .lp-project-name').allTextContents(), ['Project 6']);
  await library.getByRole('heading', { name: t('Projects with updates', '待更新项目') }).waitFor();
  await library.getByText(t('Update available · v1.1.0', '可更新至 v1.1.0'), { exact:true }).waitFor();
  const filter = id => library.locator(`.lp-library-filters [data-id="${id}"]`);
  await filter('bot').click();
  await filter('installed').click();
  assert.deepEqual(await library.locator('.lp-library-filters [aria-pressed=true]').evaluateAll(items => items.map(item => item.dataset.id)),
    ['bot', 'installed', 'updates']);
  await library.getByRole('button', { name: t('Update 1 project', '更新 1 个项目'), exact: true }).waitFor();
  await screenshot('library-bot-updates');
  await filter('installed').click();
  await filter('all').click();
  await library.getByRole('button', { name: t('Update all projects', '全部更新项目'), exact: true }).waitFor();
  const resize = page.locator('.lp-sidebar-resize');
  for (let i = 0; i < 4; i++) await resize.press('ArrowLeft');
  assert.equal(await resize.getAttribute('aria-valuenow'), '252');
  const buttons = page.locator('.lp-tab-status:visible');
  assert.equal(await buttons.count(), 2);
  for (const button of await buttons.all()) {
    const metrics = await button.evaluate(node => {
      const box = node.getBoundingClientRect(), row = node.parentElement.getBoundingClientRect();
      return { overflow: node.scrollWidth - node.clientWidth, height: box.height, aligned: box.right <= row.right && box.left >= node.previousElementSibling.getBoundingClientRect().right };
    });
    assert.ok(metrics.aligned && metrics.overflow <= 1 && metrics.height >= 24 && metrics.height <= 32, JSON.stringify(metrics));
  }
  await resize.dblclick();
  assert.equal(await resize.getAttribute('aria-valuenow'), '296');
  await screenshot('sidebar-status');
  await libraryTab.click();
  assert.equal(await library.locator('[data-id="all"]').getAttribute('aria-pressed'), 'true');
  assert.ok(await library.locator('.lp-library-card').count() > 1);
  await updates.click();
  assert.equal(await library.locator('.lp-library-card').count(), 1);
  await page.evaluate(() => window.setLibraryUpdate(false));
  await updates.waitFor({state:'hidden'});
  assert.ok(await updateFilter.locator('.lp-filter-count').isHidden());
  assert.equal(await count.innerText(), countLabel(2));
  await libraryTab.click();
  await tab.press('ArrowUp');
  assert.equal(await libraryTab.getAttribute('aria-current'), 'page');
  await count.press('Space');
  await downloads.waitFor();
  const install = downloads.getByRole('button', { name: t('Install', '安装'), exact: true });
  await install.click();
  assert.deepEqual(await page.evaluate(() => window.actions.findLast(([id]) => id === 'studio.internalControlProjectTransfer')),
    ['studio.internalControlProjectTransfer', 'update', scope, 'install']);
  await transfer('new', 'complete');
  assert.equal(await count.innerText(), countLabel(1));
  await history.click();
  assert.equal(await records.count(), 1);
  assert.ok(await records.locator('time').getAttribute('datetime'));
  assert.equal(await count.innerText(), countLabel(1));
  await count.click();
  await install.waitFor();
  await screenshot('downloads');
  const original = page.viewportSize();
  await page.setViewportSize({ width: 360, height: 640 });
  assert.ok(await downloads.evaluate(node => node.scrollWidth <= node.clientWidth));
  await install.click({ trial: true });
  await page.setViewportSize(original);
  await transfer('update', 'failed', { ...update, reason: 'offline' });
  assert.ok(await count.isHidden());
  await downloads.getByRole('button', {name:t('Clear completed', '清除已完成')}).click();
  assert.equal(await downloads.locator('.lp-transfer').count(), 1);
  await page.evaluate(() => window.updateAccount({ scopeKey: 'b'.repeat(64) }));
  await downloads.locator('.lp-downloads-empty').waitFor();
  await page.evaluate(() => window.updateAccount({ scopeKey: 'a'.repeat(64) }));
  assert.equal(await records.count(), 1, 'switching back restores this account’s failed download');
  assert.equal(await records.getByRole('button', { name: t('Retry', '重试') }).count(), 0);
  await records.getByRole('button', { name: t('Remove from history', '移除记录') }).click();
  const preview = { source: 'preview', title: t('CAD Preview', 'CAD 预览插件'), received: 3145728, total: 8388608 };
  assert.equal(await transfer('cad', 'downloading', preview), true);
  const row = downloads.locator('.lp-transfer');
  await row.getByText(t('Preview extension', '预览插件'), { exact: true }).waitFor();
  assert.equal(await row.locator('progress').getAttribute('aria-valuetext'), t('Downloading 37%', '下载中 37%'));
  await screenshot('preview-download');
  await page.setViewportSize({ width: 360, height: 640 });
  assert.ok(await downloads.evaluate(node => node.scrollWidth <= node.clientWidth));
  await screenshot('preview-download-compact');
  await row.getByRole('button', { name: t('Cancel', '取消'), exact: true }).click();
  assert.deepEqual(await page.evaluate(() => window.actions.findLast(([id]) => id === 'studio.internalControlPreviewTransfer')),
    ['studio.internalControlPreviewTransfer', 'cad', scope, 'cancel']);
  await transfer('cad', 'cancelled', preview);
  await row.getByRole('button', { name: t('Retry', '重试'), exact: true }).click();
  await transfer('cad', 'downloading', preview);
  await transfer('cad', 'installing', { ...preview, controllable: false });
  await row.getByText(t('Installing preview extension', '正在安装预览插件'), { exact: true }).waitFor();
  assert.equal(await row.getByRole('button').count(), 0);
  await transfer('cad', 'complete', { ...preview, controllable: false });
  await row.getByText(t('Preview installed', '预览插件已安装'), { exact: true }).waitFor();
  assert.equal(await row.getByRole('button').count(), 1);
  const change = { ...preview, title: t('LaTeX Preview', 'LaTeX 预览'), kind: 'update', previousVersion: '0.1.0', version: '0.2.0',
    received: 24772608, total: 66676693 };
  assert.equal(await transfer('latex', 'downloading', change), true);
  const updating = downloads.locator('.lp-transfer').filter({ hasText: 'v0.1.0 → v0.2.0' });
  await updating.getByText(t('Preview update', '预览插件更新'), { exact: true }).waitFor();
  await screenshot('preview-update-compact');
  await transfer('latex', 'complete', { ...change, received: change.total, controllable: false });
  await updating.getByText(t('Updated. Reload any windows still using the previous version.', '已更新。仍在使用旧版的窗口需要重新加载。')).waitFor();
  assert.ok(await downloads.evaluate(node => node.scrollWidth <= node.clientWidth));
  await page.setViewportSize(original);
  await screenshot('preview-updated');
  const data = [
    ['source', 'cancelled', { source: 'server', title: t('Project notes', '项目笔记'), total: 0, received: 0 }],
    ['package', 'failed', { kind: 'package', title: t('Release checklist', '发布清单') }],
    ['install', 'complete', { title: t('Reading list', '阅读清单'), total: 5242880, received: 5242880 }],
  ];
  for (const [id, result, fields] of data) {
    await transfer(id, 'downloading', fields);
    await transfer(id, result, fields);
  }
  await history.click();
  assert.equal(await records.count(), 5);
  assert.equal(await records.locator('time').count(), 5);
  await screenshot('download-history');
  const query = downloads.getByRole('searchbox');
  const status = downloads.getByRole('combobox', { name: t('Download status', '下载状态') });
  await query.fill('latex');
  await query.press('Enter');
  assert.equal(await records.count(), 1);
  await status.selectOption('failed');
  await downloads.getByText(t('No matching downloads', '没有匹配的下载记录')).waitFor();
  await downloads.getByRole('button', { name: t('Reset filters', '重置筛选') }).click();
  await status.selectOption('cancelled');
  assert.equal(await records.count(), 1);
  await status.selectOption('');
  await page.setViewportSize({ width: 360, height: 640 });
  await screenshot('download-history-compact');
  assert.ok(await downloads.evaluate(node => node.scrollWidth <= node.clientWidth));
  await page.setViewportSize(original);
  await page.evaluate(() => window.updateAccount({ status: 'signed-out', hasAccount: false, scopeKey: undefined, storeScopeKey: 'c'.repeat(64) }));
  const guest = { scope: 'c'.repeat(64) };
  assert.equal(await transfer('project', 'downloading', guest), false);
  assert.equal(await transfer('cad', 'downloading', preview), false);
  assert.equal(await transfer('guest', 'downloading', { ...preview, ...guest }), true);
  await row.getByText(t('Preview extension', '预览插件'), { exact: true }).waitFor();
  await page.evaluate(() => window.updateAccount({ status: 'authenticated', hasAccount: true, scopeKey: 'a'.repeat(64), storeScopeKey: undefined }));
  await history.click();
  assert.equal(await records.count(), 5, 'existing downloads survive a guest session');
  assert.equal(await records.getByRole('button', { name: t('Open project', '打开项目') }).count(), 0);
  await downloads.getByRole('button', { name: t('Clear completed', '清除已完成') }).click();
  assert.equal(await records.count(), 2, 'clearing completed downloads keeps failures and cancellations');
  await page.locator('#lp-tab-library').click();
  await search.fill('');
}

export async function checkLibraryExperience({ page, language, hasAccountService, checkEditorSashes, checkProjectDrop, screenshot, loads }) {
  const zh = language === 'zh-cn', t = (en, cn) => zh ? cn : en;
  const home = page.locator('.studio-launchpad'), library = home.locator('#lp-page-library');
  const tab = name => home.locator(`#lp-tab-${name}`), cards = library.locator('.lp-all .lp-library-card');
  const createLabel=t('New project','新建项目'), importLabel=t('Import project','导入项目');
  const create=library.getByRole('button',{name:createLabel,exact:true}), importProject=library.getByRole('button',{name:importLabel,exact:true});
  const checkActionsHidden=async()=>{
    for (const name of [createLabel,importLabel]) assert.equal(await home.getByRole('button',{name,exact:true}).count(),0);
  };
  const header=home.locator('.lp-sidebar');
  const searchLabel=t('Search projects, history and commands', '搜索项目、历史记录和命令');
  const center=home.getByRole('button',{name:searchLabel,exact:true});
  const settingsLabel=t('Account and settings','账号与设置'), settingsButton=header.getByRole('button',{name:settingsLabel,exact:true});
  page.setDefaultTimeout(6000);
  await cards.first().waitFor();
  assert.equal(await tab('library').getAttribute('aria-current'), 'page');
  assert.equal(await settingsButton.getAttribute('title'),settingsLabel);
  assert.deepEqual(await home.locator('.lp-tabs [data-tab]').evaluateAll(tabs => tabs.map(tab => tab.dataset.tab)),
    ['store', 'library', 'downloads', 'community', 'profile']);
  assert.equal(await library.locator('[aria-selected=true]').count(), 0);
  assert.ok(await create.isDisabled()); assert.ok(await importProject.isEnabled());
  assert.deepEqual((await cards.locator('.lp-project-name').allTextContents()).slice(0, 3), ['Sample.code-workspace','Project 8','folder.code-workspace']);
  await page.evaluate(() => window.activateProjects());
  await checkLaunchpadContrast({page,t,hasAccountService});
  if (hasAccountService) await checkDownloads(page, t, screenshot);
  const types = library.getByRole('group', { name: t('Project type', '项目类型') });
  const copy = library.getByRole('group', { name: t('Copy', '副本'), exact: true });
  const names = () => cards.locator('.lp-project-name').allTextContents();
  const type = id => types.locator(`[data-id="${id}"]`);
  await type('bot').press('Enter');
  assert.deepEqual(await names(), ['Project 8', 'Project 6', 'Project 4']);
  await copy.getByRole('button', {name:t('Installed','已安装')}).press('Space');
  assert.deepEqual(await names(), ['Project 6', 'Project 4']);
  await type('kanban').click();
  assert.deepEqual(await names(), ['Project 4']);
  await screenshot('library-filters');
  const initialViewport = page.viewportSize();
  for (const width of [320, 390, 640, 1060]) {
    await page.setViewportSize({ width, height: 680 });
    const fits = await library.locator('.lp-library-filters').evaluate(panel => {
      const types = panel.querySelector('.lp-filter-types').getBoundingClientRect();
      const copies = panel.querySelector('.lp-filter-copies').getBoundingClientRect();
      return types.bottom <= copies.top && panel.scrollWidth <= panel.clientWidth + 1 &&
        [...panel.querySelectorAll('button')].every(b => b.scrollWidth <= b.clientWidth + 1);
    });
    assert.ok(fits, `Filter groups at ${width}px`);
  }
  await page.setViewportSize(initialViewport);
  await type('workflow').click();
  assert.deepEqual(await names(), []);
  await copy.getByRole('button', {name:t('Source','源码')}).click();
  assert.deepEqual(await names(), ['Project 8']);
  const reset = library.getByRole('button', {name:t('Reset filters and search','重置筛选和搜索')});
  await reset.press('Enter');
  assert.ok(await type('all').evaluate(node => node === document.activeElement));
  await type('folder').click();
  assert.deepEqual(await names(), ['Project 5', 'Project 3', 'Project 2', 'Project 1']);
  assert.ok(await copy.isHidden());
  await reset.click();
  const source = cards.filter({hasText:'Project 8'}), downloaded = cards.filter({hasText:'Project 6'});
  await source.getByText(t('Development source','开发源码')).waitFor();
  await downloaded.getByText(t('Downloaded copy','下载副本')).waitFor();
  assert.equal(await source.locator('.lp-art-stack img').count(),2);
  const ratio = await source.locator('.lp-artwork').evaluate(el=>el.querySelector('.lp-art-stack').offsetWidth/el.offsetWidth);
  assert.ok(ratio>0.7 && ratio<0.85, 'multi-entry artwork fits inside the compact thumbnail');
  assert.equal(await cards.filter({hasText:'Project 5'}).locator('.lp-art-file').count(),3);
  await page.evaluate(()=>{window.stopLaunchpad();window.delayProjects();window.startLaunchpad();});
  await tab('library').click();
  await downloaded.getByText(t('Downloaded copy','下载副本')).waitFor();
  await page.evaluate(()=>window.activateProjects());
  await checkLaunchpadResources({ page, language, hasAccountService });
  const logo=await home.locator('.lp-titlebar .lp-brand img').boundingBox(), avatar=await header.locator('.lp-avatar').boundingBox();
  assert.deepEqual([logo.width,logo.height,avatar.width,avatar.height],[21,21,26,26]);
  await checkEditorSashes(page,false);
  await library.locator('.lp-all .lp-cover').first().evaluate(img => img.decode());
  await tab('library').click();
  await page.mouse.move(670,270);
  for (const side of ['right','left']) {
    await page.evaluate(side=>window.placeWindowControls(side),side);
    const chrome = await page.evaluate(()=>{
      const bar = document.querySelector('.lp-titlebar');
      const bounds = selector => document.querySelector(selector).getBoundingClientRect();
      const native = bounds('.window-controls-container');
      const tools = bounds('.lp-titlebar .lp-utilities');
      const brand = bounds('.lp-titlebar .lp-brand');
      const path = bounds('.lp-location .lp-back-home');
      const start = bounds('.lp-window-controls .lp-tool');
      return {
        height:bar.offsetHeight, controlsClear:native.left ? tools.right <= native.left-8 : start.left >= native.right+8,
        aligned:[start,brand,path,tools].every(b=>Math.abs(b.y+b.height/2-native.height/2)<1),
        gap:path.left-brand.right, color:getComputedStyle(bar).backgroundColor,
        nativeBackground:getComputedStyle(document.querySelector('.part.titlebar')).backgroundColor,
      };
    });
    assert.equal(chrome.height,38);
    assert.ok(chrome.controlsClear && chrome.aligned && chrome.gap>=8 && chrome.gap<=32,JSON.stringify(chrome));
    assert.equal(chrome.color,chrome.nativeBackground);
    await screenshot(side==='right'?'library-windows':'library-mac');
  }
  await screenshot('library');
  const detail = library.locator('.lp-project-details'), row = name => library.locator('.lp-index').getByRole('button',{name,exact:true});
  const openIndex = async () => {
    if (await library.locator('.lp-library-index').isHidden()) await page.locator('.lp-library-name .lp-tool, .lp-index-host .lp-tool').click();
  };
  const openCount = () => page.evaluate(()=>window.actions.filter(([id])=>id==='focus'||id==='open').length);
  // The workbench menu intentionally ignores mouseup for 100 ms after it first appears.
  const choose = (en,cn) => page.getByRole('menuitem',{name:t(en,cn),exact:true}).click({delay:150});
  const before = await openCount();
  await source.click(); await detail.getByRole('heading',{name:'Project 8',exact:true}).waitFor();
  const productAction=detail.getByRole('region',{name:t('IM integration','IM 集成'),exact:true}).getByRole('button',{name:t('Fixture action','示例操作'),exact:true});
  if(hasAccountService){await productAction.click();assert.ok(await page.evaluate(()=>window.actions.some(([id,uri,key])=>id==='studio.runLibraryProjectAction' && uri.startsWith('file:') && key==='fixture')));}
  else {assert.equal(await productAction.count(),0);assert.equal(await page.evaluate(()=>window.actions.some(([id])=>id==='studio.listLibraryProjectActions')),false);}
  await checkActionsHidden();
  await openIndex();
  assert.equal(await row('Project 8').getAttribute('aria-current'),'page');
  const [sourcePath, downloadedPath] = await page.evaluate(() => ['Project 8', 'Project 6'].map(name => window.nativeProjectPath('/projects/' + name)));
  for (const text of [t('Development source','开发源码'),'1.2.0',sourcePath,'294b1eec-23fa-42cf-9fd3-2417f71c0570','Main workflow',t('Default','默认入口')]) await detail.getByText(text,{exact:true}).waitFor();
  await openIndex(); await row('Project 6').click({button:'right'}); await choose('Copy path','复制路径');
  await page.waitForFunction(expected=>window.actions.some(([id,path])=>id==='copy' && path===expected), downloadedPath);
  await openIndex(); await row('Project 6').focus(); await page.keyboard.press('Shift+F10'); await choose('Show in file manager','在文件管理器中显示');
  await page.waitForFunction(expected=>window.actions.some(([id,path])=>id==='reveal' && path===expected), downloadedPath);
  await openIndex(); await row('Project 6').click({button:'right'}); await choose('View details','查看详情'); await detail.getByText(t('Downloaded copy','下载副本')).waitFor();
  await openIndex(); await row('Project 8').press('Enter'); await page.evaluate(()=>window.editProject(23,true)); await detail.getByText(t('Unsaved','未保存')).waitFor();
  await page.evaluate(()=>window.editProject(23,false)); await detail.getByText(t('Open','已打开'),{exact:true}).waitFor();
  assert.equal(await openCount(),before,'browsing the library must not open or focus a project');
  if (hasAccountService) await productAction.waitFor();
  await checkProjectActions(detail, t, hasAccountService, 'open', true, true);
  await checkDetailActionLayout(page, detail, async width => {
    if (width === 1440) await screenshot('project-details');
  });
  const request = () => page.evaluate(()=>JSON.parse(JSON.stringify(window.openRequests.at(-1))));
  const expectEntry = async (path, studioProjectEntry) => assert.deepEqual(await request(), {openables:[{kind:'folderUri',path}],forceNewWindow:true,studioProjectEntry});
  await detail.getByRole('button',{name:t('Switch to window','切换到项目窗口'),exact:true}).click();
  await page.waitForFunction(() => window.actions.at(-1)?.[0] === 'focus' && window.actions.at(-1)[1] === 23);
  assert.equal(await openCount(), before + 1);
  await detail.getByRole('button',{name:t('Project actions','项目操作'),exact:true}).click();
  await page.getByRole('menuitem',{name:t('Switch to window','切换到项目窗口'),exact:true}).waitFor();
  await screenshot('project-window-menu');
  await choose('Open in new window','在新窗口中打开');
  assert.deepEqual(await request(), {openables:[{kind:'folderUri',path:'/projects/Project 8'}],forceNewWindow:true,studioNewProjectWindow:true,studioProjectEntry:{}});
  await detail.getByRole('button',{name:`${t('Open entry','打开入口')}: Chat`,exact:true}).click(); await expectEntry('/projects/Project 8',{entryId:'chat'});
  await tab('library').click(); assert.equal(await library.locator('[aria-current=page]').count(),0);
  await library.locator('.lp-all .lp-library-card').first().click(); await detail.getByText(t('Workspace','工作区'),{exact:true}).waitFor();
  assert.equal(await openCount(),before+3);
  await detail.getByRole('button',{name:t('Open in new window','在新窗口打开')}).click(); assert.deepEqual(await page.evaluate(()=>window.actions.at(-1)),['open','workspaceUri',true]);
  await openIndex(); await row('folder.code-workspace').click(); await detail.getByRole('button',{name:t('Run project (IDE)','运行项目（IDE）'),exact:true}).click();
  await expectEntry('/projects/folder.code-workspace',{});
  await openIndex(); await row('Project 4').click(); await detail.getByText(t('Release package','发行包')).waitFor();
  await checkProjectActions(detail, t, hasAccountService, 'Steam', true, false, true);
  await detail.getByRole('button',{name:t('Run project (Steam)','运行项目（Steam）'),exact:true}).click();
  await expectEntry('/projects/Project 4',{});
  await detail.getByRole('button',{name:`${t('Open entry','打开入口')}: Release board`,exact:true}).click(); await expectEntry('/projects/Project 4',{entryId:'board'});
  await openIndex(); await row('Project 1').click(); await openIndex(); await row('Project 1').click({button:'right'}); await choose('Remove from history…','移除打开记录…');
  await page.locator('.lp-dialog').getByRole('button',{name:t('Remove record','移除记录'),exact:true}).click();
  await cards.first().waitFor(); await row('Project 1').waitFor({state:'detached'}); assert.equal(await detail.count(),0);
  const find = library.locator('.lp-query'); await find.fill('Project 8'); assert.equal(await cards.count(),1);
  await tab('community').click(); await home.getByText(t('Coming soon','暂未开放')).waitFor();
  await checkActionsHidden();
  await tab('library').click(); assert.equal(await find.inputValue(),'Project 8'); await find.fill('');
  await library.getByRole('button',{name:t('Installed','已安装'),exact:true}).click(); assert.equal(await cards.count(),2);
  const linked = library.getByRole('button',{name:t('Linked projects','已关联项目'),exact:true});
  if (hasAccountService) {
    const members = library.locator('.lp-product .lp-library-card .lp-project-name');
    await linked.click();
    assert.deepEqual(await members.allTextContents(), ['Project 6','Project 4']);
    await find.fill('Project 4'); assert.deepEqual(await members.allTextContents(), ['Project 4']);
    await find.fill('Project 8'); await library.getByText(t('No matching projects.','没有匹配的项目。')).waitFor();
    await find.fill('');
    await page.evaluate(()=>window.setLibraryCategory(['Project 4']));
    await members.filter({hasText:'Project 6'}).waitFor({state:'detached'});
    assert.deepEqual(await members.allTextContents(), ['Project 4']);
    const viewport = page.viewportSize();
    await page.setViewportSize({width:360,height:640}); await linked.click({trial:true});
    assert.ok(await library.evaluate(el=>el.scrollWidth<=el.clientWidth));
    await screenshot('linked-projects'); await page.setViewportSize(viewport);
    await page.evaluate(()=>{window.holdLibraryCategory=true;window.setLibraryCategory(['Project 6']);});
    await page.waitForFunction(()=>typeof window.resumeLibraryCategory==='function');
    await page.evaluate(()=>window.updateAccount({scopeKey:'b'.repeat(64)}));
    assert.equal(await members.count(),0, 'switching accounts clears the old category immediately');
    await linked.click();
    const empty = library.getByText(t('No linked projects.','没有已关联的项目。'));
    await empty.waitFor();
    await page.evaluate(()=>window.resumeLibraryCategory());
    assert.ok(await empty.isVisible(), 'an old result cannot repopulate the new account');
    await page.evaluate(()=>window.updateAccount({scopeKey:'a'.repeat(64)}));
    await linked.waitFor();
  } else {
    assert.equal(await linked.count(),0);
    assert.equal(await page.evaluate(()=>window.actions.some(([id])=>id==='studio.getLibraryProjectCategory')),false);
  }
  await library.getByRole('button',{name:t('Reset filters and search','重置筛选和搜索'),exact:true}).click();
  await checkStoreExperience({page,t,hasAccountService,screenshot});
  await checkActionsHidden();
  await tab('profile').click(); await checkActionsHidden();
  assert.ok(await center.isVisible());
  await checkLaunchpadSearch({ page, language, hasAccountService, screenshot });
  await tab('library').click();
  await home.locator('.lp-command-center').click();
  const commandCenter = page.locator('.monaco-workbench > .quick-input-widget');
  await commandCenter.getByText(t('Open folder…','打开文件夹…'),{exact:true}).click();
  await commandCenter.waitFor({state:'hidden'});
  assert.equal(await page.evaluate(()=>window.actions.findLast(([id])=>id==='pickPaths')[1].canSelectMany), false);
  await home.press('Control+o'); await home.getByRole('button',{name:t('Open workspace…','打开工作区…')}).click();
  assert.deepEqual(await page.evaluate(()=>window.actions.at(-1)),['pickWorkspace',true]);
  await tab('library').click();
  await create.click(); await page.getByRole('dialog').waitFor();
  assert.equal(await page.getByRole('dialog').locator('input[name="projectType"][value="link"]').count(), 0);
  await page.keyboard.press('Escape');
  const modal = page.locator('.lp-dialog');
  const chooseLocal = async () => {
    await importProject.click();
    await modal.getByRole('button',{name:t('Add folder','添加文件夹')}).click();
    if (await modal.locator('.lp-import-folder').count()) await modal.locator('.lp-primary').click();
    else await page.keyboard.press('Escape');
  };
  if (hasAccountService) {
    await importProject.click();
    await screenshot('import');
    await modal.getByRole('button',{name:t('Share link','分享链接')}).click();
    await modal.locator('input').fill('invalid');
    await modal.locator('.lp-primary').click();
    await modal.getByRole('alert').waitFor();
    await modal.locator('input').fill('https://example.test/projects/demo');
    await modal.locator('.lp-primary').click();
    await page.waitForFunction(() => window.actions.some(([id]) => id === 'studio.importProjectFromLink'));
  }
  await page.evaluate(()=>{ window.selectedPaths=['/projects/One','/projects/Two','/projects/One']; });
  await importProject.click();
  await modal.getByRole('button',{name:t('Add folder','添加文件夹')}).click();
  const selected = modal.locator('.lp-import-folder');
  assert.equal(await selected.count(), 2);
  await selected.first().getByRole('button').click();
  assert.equal(await selected.count(), 1);
  await modal.locator('.lp-dismiss').click();
  assert.equal(await page.evaluate(()=>window.actions.some(([id])=>id==='import')),false);
  await page.evaluate(()=>{ window.selectedPaths=undefined; });
  const oldOpens=await openCount(); await find.fill('no matching folder'); await chooseLocal();
  assert.deepEqual(await page.evaluate(()=>window.actions.filter(([id])=>id==='pickPaths').at(-1)[1]),{
    title:importLabel,openLabel:t('Add','添加'),canSelectFolders:true,canSelectFiles:false,canSelectMany:true,availableFileSystems:['file']});
  assert.equal(await find.inputValue(),'no matching folder'); assert.equal(await page.evaluate(()=>window.actions.some(([id])=>id==='import')),false);
  await page.evaluate(()=>{
    window.selectedPaths=['/projects/Imported folder'];window.delayHistory=true;
    if (window.hasAccountService) window.folderDetailImGate=new Promise(resolve=>window.resumeFolderDetailIm=resolve);
  }); await chooseLocal();
  await page.waitForFunction(()=>typeof window.resumeHistory==='function'); await page.evaluate(()=>window.resumeHistory());
  const showImported = async () => {
    await home.locator('.lp-current-project',{hasText:'Imported folder'}).waitFor();
    assert.equal(await home.getAttribute('data-page'),'workbench');
    await browseImportedFolder(page, language, hasAccountService, 'Imported folder');
    await tab('library').click();
    await library.locator('.lp-recent .lp-library-card',{hasText:'Imported folder'}).click();
    await detail.getByRole('heading',{name:'Imported folder',exact:true}).waitFor();
  };
  await showImported(); assert.equal(await find.inputValue(),'');
  if (hasAccountService) {
    const withBot = detail.locator('.lp-detail-secondary').getByRole('button',{name:t('Open with Bot…','用 Bot 打开…'),exact:true});
    await page.waitForFunction(()=>window.actions.some(([id,project])=>id==='studio.listLibraryProjectActions' && project.name==='Imported folder'));
    await withBot.waitFor(); // The account action has not resolved.
    await withBot.focus();
    await page.evaluate(()=>{window.holdFolderActions=true;window.updateAccount({scopeKey:'b'.repeat(64)});});
    await page.waitForFunction(()=>typeof window.resumeFolderActions==='function');
    assert.ok(await withBot.isVisible());
    assert.equal(await withBot.evaluate(button=>document.activeElement===button),true);
    await page.evaluate(()=>{
      window.holdFolderActions=false;window.resumeFolderActions();window.resumeFolderDetailIm();
      window.updateAccount({scopeKey:'a'.repeat(64)});
    });
  }
  await detail.locator('.lp-detail-actions').getByRole('button',{name:t('Remove from Workbench','从工作台移除')}).click();
  await page.locator('.lp-dialog[open]').getByRole('button',{name:t('Remove','移除'),exact:true}).click();
  await detail.locator('[data-key^="removeWorkbench:"]').waitFor({state:'detached'});
  await tab('library').click();
  assert.equal(await library.locator('.lp-recent .lp-library-card',{hasText:'Imported folder'}).count(),0);
  await chooseLocal(); await showImported();
  assert.equal(await openCount(),oldOpens,'import and reimport do not launch or focus a project');
  await detail.getByRole('button',{name:t('Open in new window','在新窗口打开')}).click();
  assert.deepEqual(await page.evaluate(()=>window.openRequests.at(-1)),{openables:[{kind:'folderUri',path:'/projects/Imported folder'}],forceNewWindow:true});
  await tab('library').click();
  assert.equal(await library.locator('.lp-library-grid .lp-library-card', {hasText:'Imported folder'}).count(), 1, 'the rejoined project appears only once');
  if (hasAccountService) {
    await page.evaluate(()=>{window.notify('Account A only');});
    const list=()=>page.evaluate(()=>window.localNotices());
    assert.deepEqual((await list()).map(n=>n.title),['Account A only']);
    const [notice]=await list(); await page.evaluate(()=>window.updateAccount({scopeKey:'b'.repeat(64)}));
    assert.equal((await list()).length,0); await page.evaluate(id=>window.readNotice(id),notice.id);
    await page.evaluate(()=>window.updateAccount({scopeKey:'a'.repeat(64)})); assert.equal((await list())[0].read,false);
    await page.evaluate(id=>window.readNotice(id),notice.id); assert.equal((await list())[0].read,true);
    await page.evaluate(()=>window.prewarm()); assert.equal(page.context().pages().length,1);
    const latest = home.locator('.lp-latest-notice');
    await latest.getByText('Team: Review the plan').waitFor();
    assert.equal(await home.locator('.lp-chat-launch').count(), 0);
    await page.evaluate(()=>window.imError='offline'); await latest.click();
    await home.locator('.lp-inline-chat-status').getByText(/offline/).waitFor();
    await home.locator('.lp-back-home').click();
    assert.equal(await page.locator('.part.editor').isVisible(),false); assert.equal(page.context().pages().length,1);
    await page.evaluate(()=>{window.imError='';window.socialFailure='unsupported';window.socialGate=new Promise(resolve=>window.resumeSocial=resolve);});
    await tab('profile').click(); const profile=home.locator('#lp-page-profile');
    await profile.getByRole('tab',{name:t('Recent chats','最近会话'),exact:true}).click();
    const team=profile.locator('.lp-profile-entry').filter({hasText:'Team'});
    await team.locator('.lp-avatar img').evaluate(img=>img.decode());
    assert.equal(await team.locator('button').count(), 0);
    assert.equal(await team.locator('.lp-conversation-meta time').count(), 1);
    await team.click({button:'right'});
    await choose('Remove star','取消星标');
    assert.deepEqual(await page.evaluate(() => window.actions.findLast(([id]) => id === 'studio.changeLaunchpadConversation')?.[1]), { id: 'group-team', setting: 'star', value: false });
    await team.locator('.codicon-star-full').waitFor({state:'detached'});
    await profile.locator('.lp-conversation-meta .lp-social-badge').getByText('Bot').waitFor();
    await team.click();
    const frame=profile.frameLocator('.lp-inline-chat-frame:visible iframe').frameLocator('#project-frame');
    await frame.getByText('group-team',{exact:true}).waitFor();
    assert.equal(page.context().pages().length, 1);
    assert.ok(await home.isVisible()); await frame.getByLabel('draft').fill('kept');
    await home.locator('.lp-back-home').click();
    assert.equal(await profile.getByText('me@example.test', { exact: true }).count(), 0);
    assert.equal(await profile.getByText(t('Server Connected','服务器已连接'),{exact:true}).count(),0);
    await checkProfileSections({page,profile,frame,t,screenshot}); assert.equal(loads(),7);
    assert.equal(await profile.getByRole('button',{name:settingsLabel,exact:true}).count(),0);
    await settingsButton.press('Enter'); await page.locator('.studio-launchpad-settings').waitFor();
    assert.deepEqual(await page.evaluate(()=>window.settingsDestination),{section:'account',target:'user'});
    assert.equal(await home.isVisible(),false); assert.equal(await page.locator('.part.editor').evaluate(el=>el.inert),true);
    await checkLaunchpadBackButton(page); await screenshot('settings-back-button');
    const settings=page.frameLocator(`.webview-overlay-content iframe[title="${t('Settings','设置')}"]`); await settings.locator('#profile #display-name').getByText('My account').waitFor();
    await page.locator('.studio-launchpad-app-close').click(); await home.waitFor();
    assert.equal(await settingsButton.evaluate(button=>button===document.activeElement),true);
    await page.evaluate(()=>{window.guest=true;window.signOut();});
    await profile.locator('.lp-inline-chat-frame').waitFor({state:'detached'});
    assert.equal(await latest.isVisible(),false);
    assert.equal(await profile.getByText('Saved message').count(),0); await profile.getByRole('button',{name:t('Sign in','登录'),exact:true}).click();
    await tab('library').click();
    await checkFolderBotBranches({ page, language, hasAccountService, screenshot });
  } else {
    assert.ok(!await home.locator('.lp-latest-notice').isVisible());
    await home.locator('#lp-tab-notifications').click();
    await home.locator('#lp-page-notifications').getByRole('heading',{name:t('Notifications','通知中心'),exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>window.actions.filter(([id])=>id==='studio.getSocialSnapshot').length),0);
  }
  await tab('library').click();
  for (const width of [768,480,360]) {
    await page.setViewportSize({width,height:640}); assert.ok(await find.isVisible());
    await importProject.click({trial:true}); await create.click({trial:true});
    const overflow=await home.evaluate(el=>[el.scrollWidth,el.clientWidth,Array.from(el.querySelectorAll('*')).filter(c=>{if(c.getBoundingClientRect().right<=innerWidth)return false;for(let p=c.parentElement;p&&p!==el;p=p.parentElement)if(/hidden|scroll|auto|clip/.test(getComputedStyle(p).overflowX))return false;return true;}).map(c=>[c.className,c.textContent.slice(0,40)])]);
    assert.ok(overflow[0]<=overflow[1],`overflow at ${width}: ${JSON.stringify(overflow)}`);
  }
  for (const width of [1120,768,360]) {
    await page.setViewportSize({width,height:640});
    for (const side of ['right','left']) {
      await page.evaluate(side=>window.placeWindowControls(side),side);
      const controls=page.locator('.window-controls-container'), nativeBox=await controls.boundingBox();
      const edge=await home.locator('.lp-window-controls .lp-tool').boundingBox();
      assert.ok(side==='left'?edge.x>=nativeBox.x+nativeBox.width:edge.x+edge.width<=nativeBox.x,`header must clear ${side} window controls at ${width}px`);
      await controls.click({trial:true});
      await home.locator('.lp-window-controls .lp-tool').click({trial:true});
      if (width===360) {
        await page.mouse.move(240,310);
        await screenshot(side==='right'?'compact-windows':'compact-mac');
      }
    }
  }
  await create.hover(); assert.notEqual(await create.evaluate(el=>getComputedStyle(el).backgroundColor),'rgba(0, 0, 0, 0)'); await page.mouse.move(0,0);
  await screenshot('narrow');
  await cards.filter({hasText:'Project 8'}).click(); await checkProjectActions(detail, t, hasAccountService, 'open', true, true);
  assert.ok(await detail.evaluate(el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().right<=innerWidth));
  await detail.getByText(t('Default','默认入口')).scrollIntoViewIfNeeded(); await home.locator('.lp-window-controls .lp-tool').click(); await tab('library').click();
  await page.evaluate(()=>{window.closeProject();window.clearHistory();}); await cards.first().waitFor({state:'detached'});
  await library.locator('.lp-empty').waitFor(); await checkProjectDrop(page, language, hasAccountService);
  assert.ok(!await page.evaluate(()=>window.actions.some(([id])=>id==='studio.internalEnterIdeMode'||id==='studio.builtinIm.focus')));
}
