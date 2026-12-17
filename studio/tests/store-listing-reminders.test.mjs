import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { registerListingReminders } from '../extensions/studio-workstation/src/services/store-listing-reminders.ts';

for (const language of ['en', 'zh-cn']) test(`Assistant reminds the current publisher once per approved pair (${language})`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const origin = 'https://server.example';
  const item = { entryId: randomUUID(), profileRevisionId: randomUUID(), codeRevisionId: randomUUID(), title: 'Notebook', version: '1.0.0' };
  const values = new Map(), subscriptions = [], notices = [], opened = [];
  let accountId = 'owner', focus, accountChanged, pending, items = [], refreshes = 0;
  const state = { focused: true };
  const host = {
    account: { getConnection: () => ({ serverUrl: origin, accessToken: accountId }), getAccountScopeKey: () => accountId,
      onDidChange(listener) { accountChanged = listener; } },
    context: { subscriptions, globalState: { get: key => values.get(key), update: async (key, value) => values.set(key, value) } },
    vscode: { env: { language, openExternal: async url => { opened.push(url); } }, Uri: { parse: url => url }, window: {
      state, onDidChangeWindowState(listener) { focus = listener; },
      showInformationMessage(message, action) {
        notices.push(message);
        return new Promise(resolve => { pending = () => resolve(action); });
      },
    } },
  };
  const fetcher = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, `${origin}/api/store/projects/ready-to-list`);
    assert.equal(options.headers.Authorization, `Bearer ${accountId}`);
    assert.equal(options.method ?? 'GET', 'GET');
    return Response.json({ errCode: 0, data: { items } });
  });
  const tick = async ms => { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)); };
  const start = () => registerListingReminders(host, () => refreshes++);
  start();
  await tick(1_000);
  assert.equal(notices.length, 0);
  items = [item];
  await tick(60_000);
  assert.equal(notices.length, 1);
  assert.match(notices[0], language === 'en' ? /Notebook v1.0.0.*Confirm listing/ : /Notebook v1.0.0.*确认上架/);
  await tick(60_000);
  assert.equal(notices.length, 1);
  pending(); await tick(1);
  assert.deepEqual(opened, [`${origin}/store/projects/${item.entryId}`]);
  subscriptions.pop().dispose();
  start();
  await tick(1_000);
  assert.equal(notices.length, 1, 'reminder persists across restarts');
  state.focused = false; focus();
  const before = fetcher.mock.callCount();
  item.profileRevisionId = randomUUID();
  await tick(60_000);
  assert.equal(fetcher.mock.callCount(), before);
  state.focused = true; focus();
  await tick(1_000);
  assert.equal(notices.length, 2);
  assert.equal(refreshes, 2);
  accountId = 'another'; accountChanged(); pending(); await tick(1);
  assert.equal(opened.length, 1, 'an old action must not open a different account');
  subscriptions.pop().dispose();
  await tick(60_000);
  assert.equal(notices.length, 2);
});
