import assert from 'node:assert/strict';
import capabilities from '../config/capabilities.json' with { type: 'json' };

function inlineChat(profile) {
  return profile.frameLocator('.lp-inline-chat-frame:visible iframe').frameLocator('#project-frame');
}

async function expectChat(profile, target, t) {
  const frame = inlineChat(profile);
  await frame.getByText(target, { exact: true }).waitFor();
  assert.equal(await frame.locator('html').evaluate(el => new URL(el.ownerDocument.URL).searchParams.get('studio-language')), t('en', 'zh-cn'));
  assert.equal(await profile.locator('.lp-inline-chat-frame:visible').count(), 1);
  assert.equal(profile.page().context().pages().length, 1, 'opening a chat keeps the same Launchpad window');
  return frame;
}

async function checkBotBadge(row) {
  await row.locator('.lp-avatar img').evaluate(img => img.decode());
  const badge = row.locator('.lp-social-badge');
  assert.deepEqual(await badge.evaluate(el => {
    const mark = el.querySelector('.lp-social-badge-icon');
    const style = mark && getComputedStyle(mark);
    return {
      label: el.textContent,
      image: !!el.querySelector('img'),
      glyph: !!style?.maskImage.includes('data:image/svg+xml,'),
      neutral: style?.backgroundColor === getComputedStyle(el).color,
      decorative: mark?.getAttribute('aria-hidden') === 'true',
    };
  }), { label: 'Bot', image: false, glyph: true, neutral: true, decorative: true });
}

async function openDialog(page, trigger, create, t) {
  const name = create ? t('Start a group chat', '发起群聊') : t('Add friend', '添加朋友');
  await trigger.click();
  const menu = page.getByRole('menu', { name: t('Add', '添加'), exact: true });
  await menu.waitFor();
  assert.equal(await menu.getByRole('menuitem').count(), 2);
  await menu.getByRole('menuitem', { name, exact: true }).click();
  const dialog = page.getByRole('dialog', { name, exact: true });
  const frame = dialog.frameLocator('iframe').frameLocator('#project-frame');
  await frame.getByText(create ? '/create-group' : '/add-contact', { exact: true }).waitFor();
  assert.equal(page.context().pages().length, 1);
  assert.equal(await frame.locator('html').evaluate(el => new URL(el.ownerDocument.URL).searchParams.get('studio-language')), t('en', 'zh-cn'));
  return { dialog, frame };
}

async function checkListScrollbar(page, list) {
  const viewport = page.viewportSize();
  const bounds = () => list.evaluate(el => {
    const edges = selector => {
      const { left, right } = el.querySelector(selector).getBoundingClientRect();
      return { left, right };
    };
    return { search: edges('.lp-recent-tools .lp-search-field'), row: edges('.lp-profile-entry') };
  });
  const before = await bounds();
  assert.ok(await list.evaluate(el => el.scrollHeight <= el.clientHeight));
  await page.setViewportSize({ ...viewport, height: 280 });
  await list.hover();
  const thumb = page.locator('.lp-profile-scroll > .scrollbar.vertical.visible .slider');
  const box = await thumb.boundingBox();
  assert.ok(box && box.x >= before.row.right, 'the scrollbar fits in the existing row inset');
  assert.deepEqual(await bounds(), before, 'overflow and hover keep the search field and rows aligned');
  await thumb.hover();
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 24, { steps: 4 });
  await page.mouse.up();
  assert.ok(await list.evaluate(el => el.scrollTop > 0), 'dragging the thumb scrolls the list');
  await page.mouse.move(0, 0);
  await thumb.waitFor({ state: 'hidden' });
  assert.deepEqual(await bounds(), before);
  await page.setViewportSize(viewport);
  assert.deepEqual(await bounds(), before);
}

async function checkRecentToolbar({ page, panel, names, t, screenshot }) {
  const create = panel.getByRole('button', { name: t('Add', '添加'), exact: true });
  const input = panel.getByRole('searchbox', { name: t('Search users, groups, messages and favorites', '搜索用户、群聊、聊天记录和收藏') });
  const popup = panel.locator('.lp-search-results:popover-open');
  const match = name => popup.locator('.lp-search-hit').filter({ hasText: new RegExp(name, 'i') });
  const noMatch = popup.getByText(t('No results found', '没有找到相关结果'), { exact: true });
  const viewport = page.viewportSize();
  const allNames = await names();
  await checkBotBadge(panel.locator('.lp-profile-entry').filter({ hasText: 'Build Bot' }));
  for (const width of [viewport.width, 360]) {
    await page.setViewportSize({ ...viewport, width });
    const [searchBox, createBox] = await Promise.all([input.boundingBox(), create.boundingBox()]);
    assert.ok(searchBox && createBox && searchBox.x + searchBox.width <= createBox.x &&
      Math.abs(searchBox.y + searchBox.height / 2 - createBox.y - createBox.height / 2) < 1);
    await input.fill('  sOlO '); await match('Solo').waitFor(); assert.equal(await match('Team').count(), 0);
    await input.fill('rEviEw'); await match('Team').waitFor(); assert.equal(await match('Solo').count(), 0);
    await input.fill('unmatched'); await noMatch.waitFor();
    await input.clear(); await popup.waitFor({ state: 'hidden' }); assert.deepEqual(await names(), allNames);
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth));
    await screenshot(`profile-recent-${width}`);
    await input.fill('rEviEw'); await input.press('Escape');
    assert.equal(await input.inputValue(), '');
    assert.ok(await input.isVisible()); assert.deepEqual(await names(), allNames);
  }
  await page.setViewportSize(viewport);

  const cancelled = await openDialog(page, create, true, t);
  await cancelled.frame.getByRole('button', { name: 'Cancel' }).click();
  await cancelled.dialog.waitFor({ state: 'hidden' });
  const creator = await openDialog(page, create, true, t);
  const openGroup = creator.frame.getByRole('button', { name: 'Open new group' });
  await page.evaluate(() => window.imError = 'offline'); await openGroup.click();
  await creator.dialog.getByRole('alert').waitFor();
  assert.ok(await creator.dialog.isVisible(), 'a failed chat open keeps the selection available');
  await page.evaluate(() => window.imError = '');
  await openGroup.click();
  await creator.dialog.waitFor({ state: 'hidden' });
  await expectChat(panel, 'group_created', t);
  await page.locator('.lp-back-home').click();
}

const unreadNotice = (row, t) => row.getByRole('button', { name: t('Mark read', '标为已读'), exact: true })
  .or(row.getByRole('img', { name: t('Unread', '未读'), exact: true }));

export async function checkStudioNoticeAcknowledgement({ page, rows, t }) {
  const repeatedError = 'Repeated release compilation error';
  const repeatedRow = rows.filter({ hasText: repeatedError });
  const otherRow = rows.filter({ hasText: 'Unrelated project error' });
  await page.evaluate(title => {
    window.seedLegacyNotice('1000-old',title);
    window.seedLegacyNotice('2000-old',title);
    window.notify(title);
    window.notify(title); // The first toast is closed by replacement, not by the user.
    window.notify('Unrelated project error').close();
  }, repeatedError);
  await unreadNotice(repeatedRow, t).waitFor();
  await unreadNotice(otherRow, t).waitFor();
  assert.equal(await repeatedRow.count(), 1, 'legacy and current duplicates share one row');
  await page.evaluate(title => window.acknowledgeNotice(title), repeatedError);
  await unreadNotice(repeatedRow, t).waitFor({ state: 'detached' });
  assert.equal(await unreadNotice(otherRow, t).isVisible(), true, 'project-window acknowledgement leaves other errors unread');
  await page.evaluate(title => { window.notify(title); }, repeatedError);
  await unreadNotice(repeatedRow, t).waitFor();
  assert.equal(await repeatedRow.count(), 1, 'a new failure after acknowledgement reopens the same row');
}

export async function checkTrayClearRead({ page, rows, t, hasAccountService }) {
  const cleared = rows.filter({ hasText: 'Already acknowledged workbench error' });
  const other = rows.filter({ hasText: 'Unrelated project error' });
  const repeated = rows.filter({ hasText: 'Repeated release compilation error' });
  const hosted = rows.filter({ hasText: 'Old request' });
  await page.evaluate(() => {
    const title = 'Already acknowledged workbench error';
    window.seedLegacyNotice('3000-cleared',title,{read:true});
    window.seedLegacyNotice('4000-cleared',title,{read:true});
    window.notify(title);
    window.acknowledgeNotice(title);
    window.seedLegacyNotice('5000-other-scope','Other account history',{owner:'b'.repeat(64),read:true});
  });
  await cleared.locator('.codicon-mail-read').waitFor();
  if (hasAccountService) { await hosted.waitFor(); }
  await page.waitForFunction(() => window.trayState?.items.some(item => item.title === 'Unrelated project error'));
  assert.deepEqual(await page.evaluate(async () => {
    const before = window.trayState.count, actions = window.actions.length;
    await window.trayAction('clear-read','clearRead');
    await window.trayAction('clear-again','clearRead');
    return {
      result: window.trayActionResult,
      unchanged: window.trayState.count === before,
      stored: ['3000-cleared','4000-cleared','5000-other-scope'].map(id => window.hasStoredNotice(id)),
      writes: window.actions.slice(actions).filter(([id]) => ['studio.markAllNoticesRead','studio.markAllImMessagesRead','studio.changeSocial'].includes(id)),
    };
  }), { result:{id:'clear-again',success:true}, unchanged:true, stored:[false,false,true], writes:[] });
  await cleared.waitFor({state:'detached'});
  await unreadNotice(other, t).waitFor();
  await unreadNotice(repeated, t).waitFor();
  if (!hasAccountService) return;

  await hosted.waitFor({state:'detached'});
  const invitation = rows.filter({hasText:'Dana'});
  await invitation.waitFor();
  const accept = { name: t('Accept', '接受'), exact: true };
  if (!await invitation.getByRole('button', accept).isVisible()) {
    await invitation.getByRole('button').click();
    await page.getByRole('dialog').getByRole('button', accept).waitFor();
    await page.keyboard.press('Escape');
  }
  await unreadNotice(rows.filter({hasText:'Erin'}), t).waitFor();
  await page.evaluate(() => {
    window.addSocialNotice({id:'after-clear',title:'Read after clear',source:'studio',read:true});
    window.holdScopedSocialSnapshot = true;
    window.trayAction('old-account-clear','clearRead');
  });
  await page.waitForFunction(() => typeof window.resumeScopedSocialSnapshot === 'function');
  await page.evaluate(() => {
    window.updateAccount({scopeKey:'b'.repeat(64)});
    window.resumeScopedSocialSnapshot();
  });
  await page.waitForFunction(() => window.trayActionResult?.id === 'old-account-clear');
  assert.deepEqual(await page.evaluate(() => window.trayActionResult), {id:'old-account-clear',success:false});
  await rows.filter({hasText:'Other account history'}).waitFor();
  await page.evaluate(() => window.updateAccount({scopeKey:'a'.repeat(64)}));
  await rows.filter({hasText:'Read after clear'}).waitFor();
  assert.equal(await hosted.count(), 0, 'clearing survives a rebuilt notification list for the same account');

  await page.evaluate(() => {
    window.imTrayFixture = {count:2,items:[{title:'IM unread after clear'}]};
    window.refreshInbox();
  });
  await page.waitForFunction(() => window.trayState.items.some(item => item.title === 'IM unread after clear'));
  await page.evaluate(() => window.trayAction('mark-all-after-clear','markAllRead'));
  assert.deepEqual(await page.evaluate(() => window.trayActionResult), {id:'mark-all-after-clear',success:true});
  await page.waitForFunction(() => window.trayState.count === 0);
}

export async function checkProfileSections({ page, profile, frame, t, screenshot }) {
  const tab = (en, zh) => profile.getByRole('tab', { name: t(en, zh), exact: true });
  const friends = tab('Contacts & friends', '通讯录与好友'), favorites = tab('Favorites', '收藏'), notices = tab('Notifications', '通知');
  const panel = profile.getByRole('tabpanel'), rows = panel.getByRole('listitem'), status = panel.getByRole('status');
  const statusText = regex => status.filter({ hasText: regex });
  const empty = panel.getByText(t('No friends or groups yet.', '暂无好友或群聊。'), { exact: true });
  const noMatch = panel.getByText(t('No matching friends or groups.', '没有匹配的好友或群聊。'), { exact: true });
  const names = () => rows.locator('.lp-social-text strong').allTextContents();
  const readCount = () => page.evaluate(() => window.actions.filter(([id, , view]) => id === 'studio.getSocialSnapshot' && view !== 'notices').length);
  const actions = () => page.evaluate(() => window.actions.filter(([id]) => id === 'studio.changeSocial').map(([, a]) => a));
  const button = (where, en, zh) => where.getByRole('button', { name: t(en, zh), exact: true });
  const addFriend = button(panel, 'Add', '添加');
  const search = panel.getByRole('searchbox', { name: t('Search friends and groups', '搜索好友和群聊') });
  const checkPeopleToolbar = async () => {
    const [field, action] = await Promise.all([panel.locator('.lp-social-actions .lp-search-field').boundingBox(), addFriend.boundingBox()]);
    assert.ok(field && action && field.x + field.width <= action.x &&
      Math.abs(field.y + field.height / 2 - action.y - action.height / 2) < 1, 'Add friend must be to the right of the search field on the same row');
  };
  await checkRecentToolbar({ page, panel, names, t, screenshot });
  await friends.click(); assert.equal(await profile.getByRole('tablist').getAttribute('aria-orientation'), 'horizontal');
  await checkPeopleToolbar();
  const invitation = await openDialog(page, addFriend, false, t);
  await invitation.dialog.press('Escape');
  await invitation.dialog.waitFor({ state: 'hidden' });
  await statusText(t('Loading…', '正在加载…')).waitFor(); assert.equal(await empty.isVisible(), false);
  await page.evaluate(() => { window.resumeSocial(); delete window.socialGate; });
  await statusText(/server version|服务器版本/).waitFor(); assert.equal(await empty.isVisible(), false);
  const retry = button(status, 'Retry', '重试');
  await page.evaluate(() => window.socialFailure = 'offline'); await retry.click();
  await statusText(/social data is unavailable|暂时无法读取/).waitFor(); assert.equal(await empty.isVisible(), false);
  await page.evaluate(() => window.socialFailure = undefined); await retry.click();
  const alice = rows.filter({ hasText: 'Alice' }); await alice.locator('img').evaluate(img => img.decode());
  const group = rows.filter({ hasText: 'Unlisted group' });
  const directoryNames = ['Alice', 'Build Bot', 'Unlisted group'];
  await group.waitFor(); assert.deepEqual(await names(), directoryNames);
  await checkBotBadge(rows.filter({ hasText: 'Build Bot' }));
  assert.equal(await alice.locator('.lp-social-badge').count(), 0);
  const friendRow = alice.getByRole('button');
  const back = page.locator('.lp-back-home');
  await friendRow.press('Enter');
  const info = panel.getByRole('region', { name: t('Friend info', '好友资料') });
  await info.getByText('Alice', { exact: true }).waitFor();
  assert.equal(await panel.locator('.lp-inline-chat-frame:visible').count(), 0);
  await button(info, 'Send message', '发消息').click();
  await expectChat(profile, 'alice', t);
  await back.click(); await info.waitFor();
  await back.click();
  assert.ok(await friendRow.evaluate(row => row === document.activeElement));
  await tab('Recent chats', '最近会话').click();
  await rows.filter({ hasText: 'Team' }).getByRole('button').click();
  await frame.getByText('group-team', { exact: true }).waitFor();
  assert.equal(await frame.getByLabel('draft').inputValue(), 'kept');
  await friends.click();
  await group.getByRole('button').click();
  const groupInfo = panel.getByRole('region', { name: t('Group info', '群聊信息') });
  await button(groupInfo, 'Open group chat', '进入群聊').click();
  await expectChat(profile, 'group_unlisted', t);
  await back.click(); await back.click();
  const beforeBurst = await readCount();
  await page.evaluate(() => { window.socialFailure = 'offline'; for (let i = 0; i < 5; i++) window.refreshSocial(); });
  await retry.waitFor(); assert.deepEqual(await names(), directoryNames); assert.equal(await readCount(), beforeBurst + 1);
  await page.evaluate(() => window.socialFailure = undefined); await retry.click(); await retry.waitFor({ state: 'hidden' });
  await page.evaluate(() => { window.directoryFailure = true; window.refreshSocial(); });
  await statusText(/Could not refresh groups|暂时无法刷新群聊/).waitFor();
  assert.deepEqual(await names(), directoryNames, 'a directory outage retains the cached groups and friends');
  await page.evaluate(() => window.directoryFailure = false); await retry.click(); await retry.waitFor({ state: 'hidden' });
  await search.fill('Unlisted'); await group.waitFor(); assert.deepEqual(await names(), ['Unlisted group']);
  for (const keyword of ['Visitor', 'Dana', 'Outgoing', 'Former friend']) {
    await search.fill(keyword); await noMatch.waitFor(); assert.deepEqual(await names(), []);
  }
  const reads = await readCount();
  await friends.focus(); await page.keyboard.press('ArrowRight'); await panel.getByText('Saved message').waitFor();
  await page.keyboard.press('End'); assert.equal(await notices.getAttribute('aria-selected'), 'true');
  await friends.click(); assert.equal(await search.inputValue(), 'Former friend'); await noMatch.waitFor();
  assert.equal(await readCount(), reads, 'switching between cached sections does not re-fetch or reset the search');
  await search.fill(''); await alice.waitFor();
  const menu = (en, zh) => page.getByRole('menuitem', { name: t(en, zh), exact: true });
  const remove = async () => { await friendRow.click({ button: 'right' }); await menu('Remove friend…', '删除好友…').click({ delay: 150 }); };
  await friendRow.press('Shift+F10'); await menu('View friend info', '查看好友资料').click({ delay: 150 });
  await info.getByText('Alice', { exact: true }).waitFor(); await page.keyboard.press('Escape');
  await remove();
  await button(page.locator('.lp-dialog'), 'Cancel', '取消').click(); assert.deepEqual(await actions(), []);
  await notices.click();
  const dana = rows.filter({ hasText: 'Dana' }).locator('.lp-avatar');
  await dana.locator('img').evaluate(img => img.decode());
  await dana.locator(':scope > span[hidden]').waitFor({ state: 'attached' });
  assert.equal(await rows.filter({ hasText: 'Erin' }).locator('.lp-avatar').textContent(), 'E');
  const oldRequest = rows.filter({ hasText: 'Old request' });
  await oldRequest.locator('.lp-avatar img').waitFor({ state: 'detached' });
  assert.equal(await oldRequest.locator('.lp-avatar').textContent(), 'O');
  await rows.filter({ hasText: 'Ordinary Studio notice' }).locator('.codicon-mail').waitFor();
  await screenshot('profile-notification-avatars');
  await checkStudioNoticeAcknowledgement({ page, rows, t });
  const requestDetails = page.getByRole('dialog', { name: t('Notification details', '通知详情') });
  const accept = button(requestDetails, 'Accept', '接受');
  await oldRequest.getByRole('button').press('Enter');
  await requestDetails.waitFor();
  assert.equal(await button(requestDetails, 'Decline', '拒绝').count(), 0);
  await page.keyboard.press('Escape');
  const markAll = button(panel, 'Mark all as read', '全部已读');
  const bell = button(page, 'Studio notifications', 'Studio 通知');
  const latest = page.locator('.lp-latest-notice');
  await page.evaluate(() => { window.notify('Local alert before mark all'); window.markAllFails = true; });
  await rows.filter({ hasText: 'Local alert before mark all' }).locator('.codicon-mail').waitFor();
  await latest.getByText('Team: Review the plan').waitFor();
  await markAll.click();
  await statusText(/Could not mark all|未能将所有通知标为已读/).waitFor();
  await page.evaluate(() => { window.markAllFails = false; });
  await markAll.click();
  await panel.locator('.lp-notice-dot').first().waitFor({ state: 'detached' });
  await page.waitForFunction(() => !document.querySelector('.lp-has-unread'));
  assert.equal(await markAll.isDisabled(), true);
  assert.equal(await bell.isVisible(), true);
  await latest.getByText('Team: Review the plan').waitFor();
  assert.deepEqual(await actions(), [], 'marking notices does not respond to friend requests');
  await rows.filter({ hasText: 'Dana' }).getByRole('button').click();
  await accept.click(); await requestDetails.waitFor({ state: 'hidden' });
  await rows.filter({ hasText: 'Erin' }).getByRole('button').press('Shift+F10');
  await menu('Decline', '拒绝').click({ delay: 150 });
  assert.deepEqual(await actions(), [{ action: 'accept-invite', id: 'first' }, { action: 'decline-invite', id: 'second' }]);
  await friends.click(); await rows.filter({ hasText: 'Dana' }).waitFor(); assert.deepEqual(await names(), ['Alice', 'Build Bot', 'Dana', 'Unlisted group']);
  await screenshot('profile-friends');
  await page.setViewportSize({ width: 360, height: 640 });
  await page.waitForFunction(() => document.querySelector('.lp-profile-nav').getAttribute('aria-orientation') === 'horizontal');
  await addFriend.waitFor();
  await checkPeopleToolbar();
  assert.ok(await profile.evaluate(el => [el, el.querySelector('.lp-profile-content'), el.querySelector('.lp-profile-nav')].every(n => n.scrollWidth <= n.clientWidth)));
  await friends.focus(); await page.keyboard.press('ArrowRight'); assert.equal(await favorites.getAttribute('aria-selected'), 'true');
  await page.keyboard.press('ArrowLeft'); assert.equal(await friends.getAttribute('aria-selected'), 'true');
  await friendRow.click({trial:true}); await friends.click(); assert.equal(await friends.evaluate(el => getComputedStyle(el).outlineStyle), 'none');
  await screenshot('profile-friends-narrow'); await page.setViewportSize({ width:1120, height:680 });
  await remove(); await button(page.locator('.lp-dialog'), 'Remove friend', '移除好友').click(); await alice.waitFor({state:'detached'});
  await search.fill('Alice'); await noMatch.waitFor();
  // A response authorised for A must not paint after switching to B, even when A's fetch finishes last.
  await page.evaluate(() => { window.socialGate = new Promise(resolve => window.resumeSocial = resolve); });
  const beforeSwitch = await page.evaluate(() => window.actions.length);
  await search.fill('Dana');
  await page.waitForFunction(start => window.actions.slice(start).some(([id, query]) => id === 'studio.getSocialSnapshot' && query === 'Dana'), beforeSwitch);
  await page.evaluate(() => { delete window.socialGate; window.updateAccount({scopeKey:'b'.repeat(64)}); });
  await empty.waitFor(); await page.evaluate(() => window.resumeSocial());
  assert.deepEqual(await names(), []); assert.equal(await search.inputValue(), '');
  await page.evaluate(() => window.updateAccount({scopeKey:'a'.repeat(64)})); await panel.getByText('Dana',{exact:true}).waitFor();
  await favorites.click(); await panel.getByText('Saved message').waitFor(); assert.equal(await addFriend.isVisible(), false); await screenshot('profile');
}

export async function checkProfileAccountConnection({ page, profile, t, hasAccountService }) {
  assert.equal(await profile.locator('.lp-profile-header, .lp-profile-identity').count(), 0);
  const status = profile.locator('.lp-profile-status');
  const signIn = status.getByRole('button', { name: t('Sign in', '登录'), exact: true });
  const retry = status.getByRole('button', { name: t('Retry connection', '重试连接'), exact: true });
  if (!hasAccountService) {
    assert.equal(await signIn.count(), 0);
    return;
  }
  const setStatus = (status, hasAccount = true) => page.evaluate(([status, hasAccount]) => {
    window.updateAccount({ status, statusLabel: undefined, hasAccount, scopeKey: hasAccount ? 'a'.repeat(64) : undefined });
  }, [status, hasAccount]);
  await profile.getByRole('tab', { name: t('Recent chats', '最近会话'), exact: true }).click();
  await setStatus('checking', false);
  const transition = profile.locator(':scope > .studio-loading');
  await transition.getByText(t('Checking account…', '正在检查账号…')).waitFor();
  assert.ok(await profile.locator('.lp-profile-content').isHidden());
  assert.ok(await profile.locator('.lp-profile-rail').isHidden());
  assert.equal(await status.getByRole('button').count(), 0);

  await setStatus('error');
  await status.filter({ hasText: t('Server Connection Error', '服务器连接异常') }).waitFor();
  assert.equal(await signIn.count(), 0);
  assert.equal(await profile.getByText(t('Sign in to see your recent chats.', '登录后可查看最近会话。'), { exact: true }).isVisible(), false);
  await retry.click();
  await page.waitForFunction(() => window.actions.some(([id]) => id === 'studio.refreshAccount'));
  assert.equal(await page.evaluate(() => window.actions.some(([id]) => id === 'studio.launchpadSignIn')), false);
  await setStatus('authenticated');
  await profile.getByRole('listitem').filter({ hasText: 'Team' }).waitFor();
  assert.equal(await status.getByRole('button').count(), 0);
  assert.equal(await profile.getByText('My account', { exact: true }).count(), 0);
  assert.equal(await profile.getByText('me@example.test', { exact: true }).count(), 0);

  await setStatus('expired');
  await status.filter({ hasText: t('Server Sign-in Expired', '服务器登录已过期') }).waitFor();
  assert.ok(await signIn.isVisible());
  assert.equal(await retry.count(), 0);
  await setStatus('signed-out', false);
  await signIn.waitFor();
  await setStatus('authenticated');
  await profile.getByRole('tab', { name: t('Notifications', '通知'), exact: true }).click();
}

export async function checkProfileRowInteractions({ page, profile, t, hasAccountService, screenshot }) {
  const tab = (en, zh) => profile.getByRole('tab', { name: t(en, zh), exact: true });
  const panel = profile.getByRole('tabpanel'), rows = panel.getByRole('listitem');
  const row = text => rows.filter({ hasText: text });
  const entry = text => row(text).getByRole('button');
  const menu = (en, zh) => page.getByRole('menuitem', { name: t(en, zh), exact: true });
  const unread = where => where.getByRole('img', { name: t('Unread', '未读'), exact: true });
  const notice = page.getByRole('dialog', { name: t('Notification details', '通知详情') });
  const preview = 'A long Studio error with an unbroken path_'.repeat(10);
  const date = await page.evaluate(title => {
    window.notify(title);
    const record = window.localNotices().find(n => n.title === title);
    return new Date(Number(record.id.split('-')[0])).toISOString();
  }, preview);
  const local = row('A long Studio error');
  await unread(local).waitFor();
  assert.equal(await local.locator('time').getAttribute('datetime'), date, 'local history recovers its original time from the stored ID');
  assert.equal(await local.getByRole('button').count(), 1);
  const viewport = page.viewportSize();
  for (const width of [viewport.width, 360]) {
    await page.setViewportSize({ ...viewport, width });
    const [text, time, dot] = await Promise.all([local.locator('strong').boundingBox(), local.locator('time').boundingBox(), unread(local).boundingBox()]);
    assert.ok(text && time && dot && text.x + text.width <= time.x && time.x + time.width <= dot.x && dot.x + dot.width <= width);
    assert.ok(await local.locator('strong').evaluate(el => el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis'));
    await screenshot(`profile-notifications-${width}`);
  }
  await page.setViewportSize(viewport);
  await entry('A long Studio error').press('Enter');
  await notice.getByText(preview.trim(), { exact: true }).waitFor();
  await local.locator('.lp-notice-dot').waitFor({ state: 'detached' });
  await page.keyboard.press('Escape');
  assert.ok(await entry('A long Studio error').evaluate(el => el === document.activeElement), 'closing after a read repaint restores row focus');
  await page.evaluate(() => window.notify('Read from the context menu'));
  const mark = row('Read from the context menu'); await unread(mark).waitFor();
  await mark.getByRole('button').click({ button: 'right' });
  await menu('Mark as read', '标为已读').click({ delay: 150 });
  await unread(mark).waitFor({ state: 'detached' });
  assert.equal(await notice.isVisible(), false);
  if (!hasAccountService) return;

  const time = 1741000000000;
  await page.evaluate(value => window.seedProfileRowCases(value), time);
  const direct = row('A direct chat notice'), summary = row('An IM summary');
  await unread(direct).waitFor();
  assert.equal(await direct.locator('time').getAttribute('datetime'), new Date(time).toISOString());
  assert.equal(await row('Old request').locator('time').count(), 0, 'a notice without a timestamp does not acquire a fake one');
  assert.equal(await direct.getByRole('button').count(), 1);
  assert.equal(await summary.getByRole('button').count(), 1);
  assert.deepEqual(capabilities.launchpadCollaboration, { inlineChat: true, imWindow: true, search: ['users', 'groups', 'history', 'favorites'], scopedHistory: true, modalActions: true, resizableList: true, restoreLastChat: true, cachedStartup: true, reuseChatView: true, messageContextMenu: true, contactInfo: true, groupInfo: true, favoritePreview: true });
  const back = page.locator('.lp-back-home');
  await direct.getByRole('button').click();
  await expectChat(profile, 'solo', t);
  await back.click();
  await unread(direct).waitFor({ state: 'detached' });
  await summary.getByRole('button').click();
  assert.equal(await tab('Recent chats', '最近会话').getAttribute('aria-selected'), 'true');
  await expectChat(profile, 'solo', t);
  await entry('Team').press('Shift+F10'); await menu('Remove star', '取消星标').waitFor(); await page.keyboard.press('Escape');
  await tab('Notifications', '通知').click(); await unread(summary).waitFor({ state: 'detached' });

  const request = entry('Erin'); await request.click();
  await notice.getByRole('button', { name: t('Accept', '接受'), exact: true }).waitFor();
  assert.ok(await notice.getByRole('button', { name: t('Decline', '拒绝'), exact: true }).isVisible());
  assert.equal(await page.evaluate(() => window.actions.filter(([id, action]) => id === 'studio.changeSocial' && /-invite$/.test(action.action)).length), 0);
  await page.keyboard.press('Escape');
  await panel.getByRole('button', { name: t('Mark all as read', '全部已读'), exact: true }).click();
  await panel.locator('.lp-notice-dot').first().waitFor({ state: 'detached' });
  await entry('Dana').click();
  await notice.getByRole('button', { name: t('Accept', '接受'), exact: true }).click();
  await request.press('Shift+F10'); await menu('Decline', '拒绝').click({ delay: 150 });
  assert.deepEqual(await page.evaluate(() => window.actions.filter(([id, action]) => id === 'studio.changeSocial' && /-invite$/.test(action.action)).map(([, action]) => action)), [
    { action: 'accept-invite', id: 'first' }, { action: 'decline-invite', id: 'second' },
  ]);

  await tab('Favorites', '收藏').click();
  const saved = row('Saved message');
  assert.equal(await saved.locator('time').getAttribute('datetime'), new Date(time).toISOString());
  assert.equal(await saved.getByRole('button').count(), 1);
  const opens = () => page.evaluate(() => window.actions.filter(([id]) => id === 'studio.openLaunchpadInbox').length);
  const before = await opens();
  await saved.getByRole('button').click();
  const favorite = panel.getByRole('region', { name: t('Favorite preview', '收藏预览') });
  await favorite.getByText('Saved message', { exact: true }).waitFor();
  assert.equal(await favorite.locator('time').getAttribute('datetime'), new Date(time).toISOString());
  await screenshot('favorite-preview');
  await back.click();
  const stored = entry('Favorite without conversation'); await stored.press('Space');
  await favorite.getByText('Stored message content').waitFor();
  assert.equal(await opens(), before, 'previewing either kind of favorite must not request a chat');
  await page.keyboard.press('Escape');
  await saved.getByRole('button').press('Shift+F10');
  await menu('Remove from favorites', '取消收藏').click({ delay: 150 });
  await saved.waitFor({ state: 'detached' }); await stored.waitFor();
  await tab('Contacts & friends', '通讯录与好友').click();
  await entry('Dana').waitFor();
  await entry('Alice').click({ button: 'right' }); await menu('View friend info', '查看好友资料').waitFor(); await page.keyboard.press('Escape');
  await entry('Alice').press('Enter');
  const friend = panel.getByRole('region', { name: t('Friend info', '好友资料') });
  await friend.getByText('Alice', { exact: true }).waitFor();
  assert.equal(await opens(), before);
  await screenshot('friend-detail');
  await friend.getByRole('button', { name: t('Send message', '发消息') }).click();
  await expectChat(profile, 'alice', t);
  await back.click(); await friend.waitFor();
  await back.click();
  assert.ok(await entry('Alice').evaluate(row => row === document.activeElement));
  await page.setViewportSize({ width: 360, height: 640 });
  await entry('Unlisted group').click();
  const group = panel.getByRole('region', { name: t('Group info', '群聊信息') });
  await group.getByText(t('5 members', '5 位成员')).waitFor();
  assert.equal(await panel.locator('.lp-profile-list').isVisible(), false);
  await screenshot('group-detail-narrow');
  await group.getByRole('button', { name: t('Open group chat', '进入群聊') }).click();
  await expectChat(profile, 'group_unlisted', t);
  assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth));
  await back.click(); await group.waitFor(); await back.click();
  await entry('Unlisted group').waitFor();
  await page.setViewportSize(viewport);
  await tab('Recent chats', '最近会话').click();
  await expectChat(profile, 'group_unlisted', t);
  await page.evaluate(() => { window.imError = 'offline'; });
  await entry('Team').click();
  const error = panel.getByRole('alert');
  await error.getByText('offline').waitFor();
  await page.evaluate(() => { window.imError = ''; });
  await error.getByRole('button', { name: t('Retry', '重试') }).click();
  const team = await expectChat(profile, 'group-team', t);
  await team.getByLabel('draft').fill('kept');
  const popout = profile.getByRole('button', { name: t('Open IM in a new window', '在新窗口中打开 IM') });
  const [navBox, buttonBox] = await Promise.all([profile.getByRole('tablist').boundingBox(), popout.boundingBox()]);
  assert.ok(navBox.x + navBox.width <= buttonBox.x && Math.abs(navBox.y + navBox.height / 2 - buttonBox.y - buttonBox.height / 2) < 2);
  const openIm = async () => {
    const [im] = await Promise.all([page.waitForEvent('popup'), popout.click()]);
    const full = im.frameLocator('.studio-chat-window iframe').frameLocator('#project-frame');
    await full.getByText('/home', { exact: true }).waitFor({ timeout: 8000 });
    assert.equal(await full.locator('main').evaluate(el => new URL(el.ownerDocument.URL).searchParams.get('studio-im')), 'full');
    return im;
  };
  const im = await openIm();
  assert.ok(await page.evaluate(() => window.actions.some(([id, options]) => id === 'auxiliaryWindow' && options.nativeTitlebar && options.studioChat)));
  await popout.click();
  assert.equal(await page.evaluate(() => window.actions.filter(([id]) => id === 'auxiliaryWindow').length), 1);
  assert.ok(await page.evaluate(() => window.actions.some(([id, target]) => id === 'focus' && target === 42)));
  await im.close();
  assert.equal(await team.getByLabel('draft').inputValue(), 'kept');
  const add = panel.getByRole('button', { name: t('Add','添加'), exact: true });
  await add.press('Enter');
  const actionMenu = page.getByRole('menu', { name: t('Add','添加') });
  await actionMenu.waitFor();
  await screenshot('inbox-menu');
  await actionMenu.getByRole('menuitem').first().press('Escape');
  const invitation = await openDialog(page, add, false, t);
  await invitation.dialog.press('Escape');
  await invitation.dialog.waitFor({ state: 'hidden' });
  const groupDialog = await openDialog(page, add, true, t);
  await groupDialog.frame.getByRole('button', { name: 'Cancel' }).click();
  await groupDialog.dialog.waitFor({ state: 'hidden' });
  assert.equal(await team.getByLabel('draft').inputValue(), 'kept');

  await page.locator('#lp-tab-community').click();
  await page.locator('#lp-tab-profile').click();
  await expectChat(profile, 'group-team', t);
  assert.equal(await entry('Team').getAttribute('aria-current'), 'true');
  assert.equal(await team.getByLabel('draft').inputValue(), 'kept');
  const groupBadge = entry('Team').locator('.lp-conversation-badges [aria-label="' + t('Group chat', '群聊') + '"]');
  assert.ok(await groupBadge.evaluate(el => el.classList.contains('codicon-comment-discussion')));
  const resize = panel.getByRole('separator', { name: t('Resize list', '调整列表宽度') });
  const list = panel.locator('.lp-profile-list');
  await checkListScrollbar(page, list);
  const initial = (await list.boundingBox()).width;
  const box = await resize.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + 50);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 64, box.y + 50, { steps: 6 });
  await page.mouse.up();
  assert.ok(Math.abs((await list.boundingBox()).width - initial - 64) < 2);
  await resize.press('ArrowLeft');
  assert.ok(Math.abs((await list.boundingBox()).width - initial - 52) < 2);
  await resize.dblclick();
  assert.equal((await list.boundingBox()).width, initial);
  assert.equal(await team.getByLabel('draft').inputValue(), 'kept');
  await page.evaluate(() => window.updateAccount({ status: 'checking' }));
  await profile.locator('.lp-profile-status').getByText(t('Checking account…', '正在检查账号…')).waitFor();
  await page.evaluate(() => window.updateAccount({ status: 'authenticated' }));
  assert.equal(await team.getByLabel('draft').inputValue(), 'kept', 'same-account verification preserves the active chat');
  await screenshot('inline-chat');
  await page.evaluate(() => { window.delayOpen = true; });
  await entry('Solo').click();
  await panel.locator('.lp-inline-chat-status .studio-loading').waitFor();
  await page.waitForFunction(() => window.finishOpening);
  await page.evaluate(() => { window.delayOpen = false; });
  await entry('Team').click();
  await expectChat(profile, 'group-team', t);
  await page.evaluate(() => { window.finishOpening(); window.refreshInbox(); });
  assert.equal(await team.getByLabel('draft').inputValue(), 'kept');
  assert.equal(await entry('Team').getAttribute('aria-current'), 'true');
  await entry('Build Bot').click();
  const bot = await expectChat(profile, 'bot-chat', t);
  await bot.locator('main').evaluate(el => el.ownerDocument.defaultView.parent.postMessage({
    type: 'steamharness:web-app-open-conversation', nonce: 'fixture', conversation: 'solo',
  }, '*'));
  const solo = await expectChat(profile, 'solo', t);
  assert.equal(await entry('Solo').getAttribute('aria-current'), 'true');
  await solo.locator('main').evaluate(el => el.ownerDocument.defaultView.parent.postMessage({
    type: 'steamharness:web-app-close', nonce: 'fixture',
  }, '*'));
  await panel.locator('.lp-profile-placeholder').waitFor();
  assert.equal((await list.boundingBox()).width, initial);
  assert.ok(await entry('Solo').evaluate(row => row === document.activeElement));
  await entry('Team').click();
  await expectChat(profile, 'group-team', t);
  const reopened = await openIm();
  const closed = reopened.waitForEvent('close');
  await page.evaluate(() => window.updateAccount({ scopeKey: 'b'.repeat(64) }));
  await closed;
  await profile.locator('.lp-inline-chat-frame').first().waitFor({ state: 'detached' });
  assert.ok(await profile.locator('.lp-profile-rows').getByText('Team', { exact: true }).isHidden());
  await profile.locator('.lp-profile-placeholder').waitFor();
}
