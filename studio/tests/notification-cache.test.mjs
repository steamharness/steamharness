import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { noticeDestinations, StudioNotificationInbox } from './src/vs/workbench/browser/studioNotificationInbox.ts';
      export { CommandsRegistry } from './src/vs/platform/commands/common/commands.ts';
    `,
    resolveDir: fileURLToPath(new URL('../upstream/vscode/', import.meta.url)),
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
});

test('online notices prefer the surface that can show or act on their result', () => {
  const module = { exports: {} };
  new Function('module', 'exports', 'require', outputFiles[0].text)(module, module.exports, createRequire(import.meta.url));
  const { noticeDestinations } = module.exports;
  const routes = (type, kind, ref) => noticeDestinations({ origin: 'online', target: { type, ref }, kind });
  assert.deepEqual(routes('orders', 'order.completed', 'balance'), ['overview', 'web']);
  assert.deepEqual(routes('orders', 'order.completed'), ['overview', 'web']);
  assert.deepEqual(routes('orders', 'order.completed', 'plans'), ['plans', 'web']);
  assert.deepEqual(routes('orders', 'order.failed'), ['web', 'orders']);
  assert.deepEqual(routes('orders', 'order.cancelled'), ['orders', 'web']);
  assert.deepEqual(routes('payments', 'order.refunded'), ['web', 'orders']);
  assert.deepEqual(routes('payments', 'order.refund-failed'), ['web']);
  assert.deepEqual(routes('plans', 'quota.low'), ['plans', 'web']);
  assert.deepEqual(routes('plans', 'plan.expired'), ['web', 'plans']);
  assert.deepEqual(routes('models', 'model.updated'), ['models', 'web']);
  assert.deepEqual(routes('account', 'announcement'), ['account', 'web']);
  assert.deepEqual(routes('account', 'ai.welcome-pack'), ['account']);
  assert.deepEqual(routes('account', 'security.admin'), ['web']);
  assert.deepEqual(routes('account', 'permissions.project'), ['web']);
  assert.deepEqual(routes('review', 'store.submitted'), ['web']);
  assert.deepEqual(routes('join', 'im.join.requested'), ['native']);
});

const all = { filter: 'all' };
const local = { filter: 'all', origin: 'local' };
const store = { filter: 'all', category: 'store', origin: 'online' };

async function fixture(t) {
  let now = 100000,
    change;
  const module = { exports: {} };
  class Clock extends Date {
    static now() {
      return now;
    }
  }
  new Function('module', 'exports', 'require', 'Date', outputFiles[0].text)(
    module,
    module.exports,
    createRequire(import.meta.url),
    Clock,
  );
  const heads = { local: 1, online: 1, chat: 1 };
  const calls = [];
  const state = {
    chatUnread: 1,
    heads,
    offline: false,
    previews: [],
    unread: 1,
    byOrigin: { local: {}, online: {} },
    counts: {},
  };
  const page = (id = 'notice') => ({
    items: [{ id, version: heads.online, origin: 'online', title: 'Review', detail: 'Project', time: now }],
    heads: { ...heads },
    offline: false,
  });
  const host = {
    summary: () => structuredClone(state),
    page: () => page(),
    change: () => true,
    respond: () => true,
  };
  const commands = {
    onDidExecuteCommand(callback) {
      change = (owner) =>
        callback({ commandId: 'studio.internalUpdateAccountMenuState', args: [{ workspaceOwner: owner }] });
      return { dispose() {} };
    },
    async executeCommand(name, owner, op) {
      if (name === 'studio.internalGetAccountMenuState') return { workspaceOwner: 'a' };
      assert.equal(name, 'studio.internalNotifications');
      calls.push({ owner, ...op });
      return host[op.kind](owner, op);
    },
  };
  const inbox = new module.exports.StudioNotificationInbox({ keys: () => [] }, commands);
  t.after(() => inbox.dispose());
  await setImmediate();
  const refresh = async () => {
    inbox.refresh();
    await setImmediate();
  };
  const push = (owner, version) =>
    module.exports.CommandsRegistry.getCommand('studio.internalNotificationChanged').handler(undefined, owner, version);
  return { inbox, host, state, heads, calls, change, page, refresh, push, tick: (ms) => (now += ms) };
}

test('first-page warmup overlaps a slow summary and never marks, opens or delivers any item', async (t) => {
  const { inbox, host, change, calls, state } = await fixture(t);
  const late = Promise.withResolvers();
  host.summary = () => late.promise;
  change('b');
  await delay(330);
  assert.deepEqual(
    calls.filter((c) => c.owner === 'b').map((c) => c.kind),
    ['summary', 'page'],
  );
  assert.ok(inbox.cachedPage(all));
  late.resolve(structuredClone(state));
  await setImmediate();
  assert.equal(inbox.page({ ...all, q: '   ' }).pending, undefined);
  assert.equal(inbox.cachedNotice('notice').detail, 'Project');
});

test('a first IM snapshot invalidates only preloaded pages missing its conversations', async t => {
  const { inbox, host, change, state, page } = await fixture(t);
  const summary = Promise.withResolvers(), slow = Promise.withResolvers();
  host.summary = () => summary.promise;
  change('b');
  const before = { ...page(), heads: { ...state.heads, chat: 0 } };
  host.page = () => before;
  await inbox.page(all).pending;
  await inbox.page(local).pending;
  const collab = { ...all, category: 'collaboration' };
  host.page = () => slow.promise;
  const loading = inbox.page(collab);
  summary.resolve(structuredClone(state));
  await setImmediate();
  assert.equal(inbox.cachedPage(all), undefined);
  assert.ok(inbox.cachedPage(local));
  host.page = () => page('current');
  slow.resolve(before);
  assert.equal((await loading.pending).items[0].id, 'current');
});

test('same query shares a request, fresh pages render synchronously, stale pages refresh once and then expire', async (t) => {
  const { inbox, host, page, tick, calls } = await fixture(t);
  const first = inbox.page(all);
  assert.equal(inbox.page({ q: '', filter: 'all' }).pending, first.pending);
  const value = await first.pending;
  assert.equal(inbox.page(all).cached, value);
  assert.equal(inbox.page(all).pending, undefined);
  assert.equal(calls.filter((c) => c.kind === 'page').length, 1);
  tick(15001);
  const delayed = Promise.withResolvers();
  host.page = () => delayed.promise;
  const refresh = inbox.page(all);
  assert.equal(refresh.cached, value);
  assert.equal(inbox.cachedNotice('notice'), undefined);
  assert.equal(inbox.page(all).pending, refresh.pending);
  delayed.resolve(page('new'));
  await refresh.pending;
  assert.equal(inbox.cachedPage(all).items[0].id, 'new');
  tick(90001);
  assert.equal(inbox.cachedPage(all), undefined);
});

test('keeps query and cursor boundaries, limits retained pages, and drops only affected sources on new versions', async (t) => {
  const { inbox, heads, state, refresh } = await fixture(t);
  for (let i = 0; i < 14; i++) await inbox.page({ ...all, before: String(i) }).pending;
  assert.equal(inbox.cachedPage({ ...all, before: '1' }), undefined);
  assert.ok(inbox.cachedPage({ ...all, before: '2' }));
  assert.equal(inbox.cachedPage({ ...all, before: '2', q: 'project' }), undefined);
  for (const query of [local, store, all, { filter: 'unread' }]) await inbox.page(query).pending;
  state.chatUnread++;
  await refresh();
  assert.equal(inbox.cachedPage(all), undefined);
  assert.equal(inbox.cachedPage({ filter: 'unread' }), undefined);
  assert.ok(inbox.cachedPage(store));
  assert.ok(inbox.cachedPage(local));
  heads.online++;
  await refresh();
  assert.equal(inbox.cachedPage(store), undefined);
  assert.ok(inbox.cachedPage(local));
  heads.local++;
  await refresh();
  assert.equal(inbox.cachedPage(local), undefined);
});

test('an account switch drops warm data and an old response cannot win even after switching back', async (t) => {
  const { inbox, host, change, page } = await fixture(t);
  await inbox.page(local).pending;
  const old = Promise.withResolvers();
  host.page = () => old.promise;
  const pending = inbox.page(all).pending;
  change('b');
  assert.equal(inbox.cachedPage(local), undefined);
  change('a');
  host.page = () => page('current');
  await inbox.page(all).pending;
  old.resolve(page('stale'));
  await assert.rejects(pending);
  assert.equal(inbox.cachedPage(all).items[0].id, 'current');
  inbox.setPreviewOwner('b');
  assert.equal(inbox.cachedNotice('current'), undefined);
  inbox.setPreviewOwner('a');
  assert.equal(inbox.cachedPage(all), undefined);
});

test('a superseded page cannot put a withdrawn notice back into any cached view', async (t) => {
  const { inbox, host, page, heads, refresh } = await fixture(t);
  const old = page('withdrawn');
  const delayed = Promise.withResolvers();
  host.page = () => delayed.promise;
  const pending = inbox.page(all).pending;
  heads.online++;
  await refresh();
  host.page = () => ({ ...page(), items: [] });
  delayed.resolve(old);
  assert.deepEqual((await pending).items, []);
  assert.equal(inbox.cachedNotice('withdrawn'), undefined);
  assert.deepEqual(inbox.cachedPage(all).items, []);
});

test('failed and partial pages remain retryable, mutations and decisions invalidate other filters and in-flight reads', async (t) => {
  const { inbox, host, page } = await fixture(t);
  host.page = () => {
    throw new Error('network');
  };
  await assert.rejects(inbox.page(all).pending, /network/);
  host.page = () => ({ ...page(), offline: true });
  assert.ok((await inbox.page(all).pending).offline);
  assert.equal(inbox.cachedPage(all), undefined);
  host.page = () => page();
  await inbox.page(all).pending;
  const delayed = Promise.withResolvers();
  host.page = () => delayed.promise;
  const pending = inbox.page(store).pending;
  await inbox.change('read', ['notice']);
  assert.equal(inbox.cachedPage(all), undefined);
  delayed.resolve(page('before-read'));
  await assert.rejects(pending);
  host.page = () => page();
  for (const op of ['archive', 'restore', 'respond']) {
    await inbox.page(store).pending;
    if (op === 'respond') await inbox.respond('notice', true);
    else await inbox.change(op, ['notice']);
    assert.equal(inbox.cachedPage(store), undefined);
  }
});

test('only an active account stream can evict its cached online pages while the summary is still loading', async (t) => {
  const { inbox, push, heads } = await fixture(t);
  await inbox.page(all).pending;
  await inbox.page(local).pending;
  push('b', 9);
  assert.ok(inbox.cachedPage(all));
  push('a', 2);
  assert.equal(inbox.cachedPage(all), undefined);
  assert.ok(inbox.cachedPage(local));
  heads.online = 2;
  await inbox.page(all).pending;
  push('a', 1);
  assert.ok(inbox.cachedPage(all));
});
