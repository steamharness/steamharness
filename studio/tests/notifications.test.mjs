import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';

const bundle = await build({
  stdin: {
    contents: "export * from './notification-hub'; export * from './notification-store';",
    resolveDir: path.resolve('extensions/studio-workstation/src'),
    loader: 'ts',
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
});
const module = { exports: {} };
runInNewContext(bundle.outputFiles[0].text, {
  module,
  exports: module.exports,
  require: createRequire(import.meta.url),
  process,
  URL,
  console,
});
const { LocalNotifications, recordRun, mergePage, snapshot, conversations } = module.exports;
const dir = async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'studio-inbox-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};

test('two windows share typed local notifications, never another account, including read-all races', async (t) => {
  const root = await dir(t);
  const desktop = new LocalNotifications(path.join(root, 'a')),
    web = new LocalNotifications(path.join(root, 'a'), true);
  const separate = new LocalNotifications(path.join(root, 'b'));
  const record = { key: 'version1', kind: 'update', detail: 'Notebook' };
  const id = desktop.add(record);
  assert.equal(web.add(record), undefined);
  assert.equal(web.get(id).title, '有可用的项目更新');
  const head = web.summary().version;
  web.add({ ...record, key: 'version2' });
  assert.equal(desktop.change({ action: 'read', through: head }), 1);
  assert.equal(web.summary().unread, 1);
  assert.equal(web.change({ action: 'archive', through: web.summary().version }), 1);
  assert.equal(desktop.page({ filter: 'archived' }).items[0].id, id);
  assert.equal(separate.get(id), undefined);
  assert.equal(web.page({ q: 'note' }).items.length, 1);
  assert.equal(desktop.claim().length, 1);
  assert.equal(web.claim().length, 0);
});

test('active foreground success is quiet, distinct waits stay actionable, finished events are deduplicated', async (t) => {
  const root = await dir(t);
  const store = new LocalNotifications(root);
  const send = (status, background = false, id = 'id') =>
    recordRun(root, 'p', root, { id, projectId: 'p', status, entryId: 'main', args: 'private' }, background);
  send('success');
  assert.equal(store.summary().unread, 0);
  send('waiting_for_input');
  send('waiting_for_input');
  const first = store.summary().latest;
  assert.equal(store.page({ filter: 'pending' }).items.length, 1);
  store.change({ action: 'read', ids: [first.id] });
  assert.equal(store.change({ action: 'archive', ids: [first.id] }), 0);
  send('running');
  send('waiting_for_input');
  assert.equal(store.get(first.id).task, 'done');
  send('failed');
  send('failed');
  send('success', true, 'second');
  assert.equal(store.page({ filter: 'pending' }).items.length, 0);
  assert.equal(store.summary().unread, 2);
  assert.doesNotMatch(JSON.stringify(store.page()), /private/);
});
test('merged cursors preserve interleaved and same-time records across online, local and IM pages', async (t) => {
  const root = await dir(t);
  const local = new LocalNotifications(path.join(root, 'a')),
    cloud = new LocalNotifications(path.join(root, 'b'));
  for (let n = 0; n < 24; n++)
    (n % 2 ? local : cloud).add({ key: 'e' + n, kind: 'download', detail: String(n) }, 100 + (n % 4));
  const chats = conversations([{ id: 'chat', title: 'Room', detail: 'Hello', time: 121, count: 9 }]);
  const online = async (q) => {
    const data = cloud.page(q);
    for (const row of data.items) row.origin = 'online';
    return data;
  };
  const seen = new Set();
  let before;
  for (let n = 0; n < 10; n++) {
    const page = await mergePage({ limit: 4, before }, chats, (q) => local.page(q), online);
    for (const row of page.items) {
      assert.ok(!seen.has(row.id));
      seen.add(row.id);
    }
    before = page.next;
    if (!before) break;
  }
  assert.equal(seen.size, 25);
  const state = snapshot(cloud.summary(), local.summary(), chats, [], false);
  assert.equal(state.unread, 33);
  assert.equal(state.chatUnread, 9);
  assert.equal(state.byOrigin.local.library, 12);
  assert.equal(state.byOrigin.online.library, 12);
  assert.equal(state.byOrigin.online.collaboration, undefined);
  assert.equal(state.counts.collaboration, 9);
  assert.equal(state.latest.title, 'Room');
  assert.equal(
    (await mergePage({ origin: 'local', filter: 'pending' }, chats, (q) => local.page(q), online)).items.length,
    0,
  );
});

test('process termination only reports the still executing run of its original project', async (t) => {
  const root = await dir(t),
    store = new LocalNotifications(root);
  const runs = new module.exports.ActiveRuns(root, 'p', root);
  for (const id of ['active', 'settled', 'waiting'])
    runs.observe({ projectId: 'p', entryId: 'main', id, status: 'running' });
  runs.observe({ projectId: 'p', entryId: 'main', id: 'settled', status: 'success' });
  runs.observe({ projectId: 'p', entryId: 'main', id: 'waiting', status: 'waiting_for_input' });
  runs.observe({ projectId: 'other', entryId: 'main', id: 'foreign', status: 'running' });
  runs.interrupted();
  runs.interrupted();
  assert.equal(store.summary().unread, 1);
  assert.equal(store.summary().latest.target.id, 'active');
});
test('incremental reconciliation drops withdrawn and read rows without skipping later arrivals', async () => {
  const calls = [];
  const api = async (path) => {
    calls.push(path);
    return path.includes('after=2')
      ? { next: 3, items: [{ id: 'old', read: true }], withdrawn: ['revoked'] }
      : { next: 4, items: [{ id: 'new', read: false }], withdrawn: [] };
  };
  const result = await module.exports.refreshOnline(api, { version: 2 }, [{ id: 'old' }, { id: 'revoked' }], {
    version: 4,
    unread: 1,
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].id, 'new');
  assert.deepEqual(calls, ['/changes?after=2&through=4', '/changes?after=3&through=4']);
});
